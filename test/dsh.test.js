import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Same isolation as test/plugin.test.js: `readStoredAuth()` reads the real
// opencode auth.json and CODEARTS_CLI_AK/SK may leak from the environment.
// Without a fake HOME the "no credentials" path would hit the real gateway.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "codearts-dsh-home-"));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.CODEARTS_CLI_AK;
delete process.env.CODEARTS_CLI_SK;
delete process.env.CODEARTS_LANG;
delete process.env.LC_ALL;
delete process.env.LANG;

const { apply, Config } = await import("../.tsc/dsh/index.js");

/** A fake llm runtime that records what the plugin registers. */
function fakeLlm() {
  const calls = {
    providers: undefined,
    adapter: undefined,
    entries: [],
    replaces: 0,
  };
  return {
    calls,
    llm: {
      registerAdapter(providers, adapter) {
        calls.providers = providers;
        calls.adapter = adapter;
        const handle = () => {};
        handle.replace = (next) => {
          calls.replaces += 1;
          calls.providers = next;
        };
        return handle;
      },
      registerConfigurableProviders(entries) {
        calls.entries = entries;
        return () => {};
      },
    },
  };
}

/** A fake DSH context with the services this plugin touches. */
function fakeCtx(options = {}) {
  const cleanups = [];
  const listeners = new Map();
  const { llm } = options;
  const services = new Map(options.services ?? []);
  return {
    cleanups,
    listeners,
    ctx: {
      llm,
      get(name) {
        return services.get(name);
      },
      effect(fn) {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
        return cleanup;
      },
      on(event, listener) {
        listeners.set(event, listener);
        return () => listeners.delete(event);
      },
    },
  };
}

test("DSH: registers the codearts route, directory entry and settings namespace", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [["settings", { describe: () => [{ ns: "codearts-provider" }] }]],
  });

  await apply(ctx, { autoCheckin: false });
  for (const cleanup of cleanups) cleanup();

  assert.deepEqual(calls.providers, ["codearts"]);
  assert.equal(calls.entries.length, 1);
  const entry = calls.entries[0];
  assert.equal(entry.provider, "codearts");
  assert.equal(entry.displayName, "Huawei CodeArts");
  assert.equal(entry.settingsNs, "codearts-provider");
  assert.equal(entry.declared, true);
  assert.deepEqual(entry.settingsPath, []);
  // The client card writes exactly these references.
  assert.deepEqual(entry.nativeAuth, {
    env: ["CODEARTS_AK", "CODEARTS_SK"],
    oauth: false,
  });

  // No credentials: the advertised catalog is the single hint model, and its
  // name points at the DSH settings page (there is no /connect in DSH).
  const models = await calls.adapter.listModels();
  assert.equal(models.length, 1);
  assert.equal(models[0].id, "connect-required");
  assert.equal(models[0].provider, "codearts");
  assert.match(models[0].name, /Settings → Models → Huawei CodeArts/);

  assert.deepEqual(calls.adapter.providerInfo("codearts"), {
    id: "codearts",
    name: "Huawei CodeArts",
  });
});

test("DSH: an include-group namespace key is accepted", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [
      [
        "settings",
        {
          describe: () => [
            { ns: "llm-pi-ai" },
            { ns: "include:codearts-provider" },
          ],
        },
      ],
    ],
  });

  await apply(ctx, { autoCheckin: false });
  for (const cleanup of cleanups) cleanup();

  assert.equal(calls.entries[0].settingsNs, "include:codearts-provider");
});

test("DSH: a host without the settings provider still activates", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({ llm });

  await apply(ctx, { autoCheckin: false });
  for (const cleanup of cleanups) cleanup();

  assert.equal(calls.entries[0].settingsNs, "codearts-provider");

  // The model is still advertised (the hint), so the composer has something
  // to show while the row is unconfigured.
  const models = await calls.adapter.listModels();
  assert.equal(models[0].id, "connect-required");
});

test("DSH: Chinese locale localizes the display name and hint", async () => {
  process.env.CODEARTS_LANG = "zh-cn";
  try {
    const { calls, llm } = fakeLlm();
    const { ctx, cleanups } = fakeCtx({ llm });
    await apply(ctx, { autoCheckin: false });
    for (const cleanup of cleanups) cleanup();

    assert.equal(calls.entries[0].displayName, "华为云 CodeArts");
    assert.equal(
      calls.adapter.providerInfo("codearts").name,
      "华为云 CodeArts",
    );
    const models = await calls.adapter.listModels();
    assert.match(models[0].name, /设置 → 模型/);
  } finally {
    delete process.env.CODEARTS_LANG;
  }
});

test("DSH: streaming without credentials fails with the AK/SK guidance", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({ llm });
  await apply(ctx, { autoCheckin: false });
  for (const cleanup of cleanups) cleanup();

  const stream = calls.adapter.stream({ model: "glm-5.3-flash", messages: [] });
  await assert.rejects(stream.next(), /未配置凭证/);
});

test("DSH: credentials resolve from the host credential service, per call", async () => {
  const { calls, llm } = fakeLlm();
  let stored = { ak: "AK1", sk: "SK1" };
  let resolved = 0;
  const credentials = {
    async resolve(ref) {
      resolved += 1;
      if (ref === "CODEARTS_AK") return { value: stored.ak, source: "file" };
      if (ref === "CODEARTS_SK") return { value: stored.sk, source: "file" };
      return undefined;
    },
  };
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [["credentials", credentials]],
  });
  // A closed loopback port: with credentials present the request reaches the
  // transport, and fails there instead of on the credential gate — without
  // touching the real gateway.
  await apply(ctx, { autoCheckin: false, baseURL: "http://127.0.0.1:9" });
  for (const cleanup of cleanups) cleanup();

  // A request with credentials now proceeds to the network. The gateway is not
  // reachable from the test, so the interesting part is that the adapter got
  // past the credential gate (the failure is a transport error, not the
  // "未配置凭证" message).
  const stream = calls.adapter.stream({
    model: "glm-5.3-flash",
    messages: [],
    signal: AbortSignal.timeout(250),
  });
  await assert.rejects(stream.next(), (error) => {
    assert.doesNotMatch(String(error?.message ?? error), /未配置凭证/);
    return true;
  });
  assert.ok(resolved >= 2, "both references are resolved for one request");

  // Rotating the stored value is picked up by the next request: the service
  // must not cache across operations.
  stored = { ak: "AK2", sk: "SK2" };
  const before = resolved;
  const second = calls.adapter.stream({
    model: "glm-5.3-flash",
    messages: [],
    signal: AbortSignal.timeout(250),
  });
  await second.next().catch(() => undefined);
  assert.ok(resolved > before, "a later request re-resolves the credential");
});

test("DSH: a credential change re-runs discovery and announces the topology", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, listeners, cleanups } = fakeCtx({ llm });
  try {
    await apply(ctx, { autoCheckin: false });
    // Boot announces the first inventory with one topology event.
    assert.equal(calls.replaces, 1);

    const listener = listeners.get("credentials/reference-updated");
    assert.ok(
      typeof listener === "function",
      "the plugin listens for credential writes",
    );

    listener("SOMETHING_ELSE");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      calls.replaces,
      1,
      "unrelated references do not refresh the catalog",
    );

    listener("CODEARTS_AK");
    // With no credentials the discovery falls back to the hint model, which is
    // the same inventory, so no further topology event is needed.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls.replaces, 1);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
});

test("DSH: image blocks are inlined as image_url data URLs", async () => {
  const { calls, llm } = fakeLlm();
  const seen = [];
  const attachments = {
    async readImageRequest(ref, target, signal) {
      seen.push({ ref, target, signal: signal !== undefined });
      return { data: Uint8Array.from([1, 2, 3, 4]), mediaType: "image/png" };
    },
  };
  const credentials = {
    async resolve(ref) {
      return ref === "CODEARTS_AK"
        ? { value: "AK" }
        : ref === "CODEARTS_SK"
          ? { value: "SK" }
          : undefined;
    },
  };
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [
      ["credentials", credentials],
      ["attachments", attachments],
    ],
  });
  await apply(ctx, { autoCheckin: false, baseURL: "http://127.0.0.1:9" });

  const originalFetch = globalThis.fetch;
  let captured = "";
  globalThis.fetch = async (request) => {
    captured = await request.text();
    return new Response(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    const stream = calls.adapter.stream({
      model: "glm-5.3-flash",
      signal: AbortSignal.timeout(2000),
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            {
              type: "image",
              attachment: {
                attachmentId: "abc",
                mediaType: "image/png",
                width: 427,
                height: 89,
                bytes: 4,
              },
            },
          ],
        },
      ],
    });
    const first = await stream.next();
    assert.equal(first.done, false);

    const body = JSON.parse(captured);
    assert.equal(body.model, "glm-5.3-flash");
    const user = body.messages.find((message) => message.role === "user");
    assert.deepEqual(
      user.content.map((part) => part.type),
      ["text", "image_url"],
    );
    assert.equal(
      user.content[1].image_url.url,
      "data:image/png;base64,AQIDBA==",
    );
    assert.deepEqual(seen[0].ref, {
      attachmentId: "abc",
      mediaType: "image/png",
      width: 427,
      height: 89,
      bytes: 4,
    });
    // DSH's ImageRequestTarget is exactly { width, height, maxBytes }. With
    // compression off the target carries the source's own size, which is the
    // host's pass-through shape: nothing is re-encoded.
    assert.deepEqual(seen[0].target, {
      width: 427,
      height: 89,
      maxBytes: 4,
    });
    assert.equal(seen[0].signal, true, "the request signal is forwarded");
  } finally {
    globalThis.fetch = originalFetch;
    for (const cleanup of cleanups) cleanup();
  }
});

test("DSH: imageRequestTarget advertises DSH's exact target fields", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({ llm });
  await apply(ctx, { autoCheckin: false });
  for (const cleanup of cleanups) cleanup();

  assert.deepEqual(
    calls.adapter.imageRequestTarget("codearts", "glm-5.3-flash", {
      width: 1024,
      height: 768,
    }),
    {
      width: 1024,
      height: 768,
      maxBytes: 10 * 1024 * 1024,
    },
  );
  // A zero/missing dimension must never produce an invalid target.
  const fallback = calls.adapter.imageRequestTarget(
    "codearts",
    "glm-5.3-flash",
    {},
  );
  assert.ok(fallback.width > 0 && fallback.height > 0);
});

test("DSH: compressImages lowers the target to the quality-60 fallback", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({ llm });
  await apply(ctx, { autoCheckin: false, compressImages: true });
  for (const cleanup of cleanups) cleanup();

  // The host walks its 85/75/60 ladder and keeps the smallest encoding when
  // none fits, so an unreachable budget is how "always quality 60" is asked
  // for; dimensions stay native and only the encoder quality changes.
  assert.deepEqual(
    calls.adapter.imageRequestTarget("codearts", "glm-5.3-flash", {
      width: 1024,
      height: 768,
      bytes: 400000,
    }),
    {
      width: 1024,
      height: 768,
      maxBytes: 1024,
    },
  );
});

test("DSH: an image on a host without the attachment service fails loudly", async () => {
  const { calls, llm } = fakeLlm();
  const credentials = {
    async resolve(ref) {
      return ref === "CODEARTS_AK"
        ? { value: "AK" }
        : ref === "CODEARTS_SK"
          ? { value: "SK" }
          : undefined;
    },
  };
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [["credentials", credentials]],
  });
  await apply(ctx, { autoCheckin: false, baseURL: "http://127.0.0.1:9" });

  const stream = calls.adapter.stream({
    model: "glm-5.3-flash",
    messages: [
      {
        role: "user",
        content: [{ type: "image", attachment: { attachmentId: "abc" } }],
      },
    ],
  });
  await assert.rejects(stream.next(), /附件服务不可用/);
  for (const cleanup of cleanups) cleanup();
});

test("DSH: discovery uses credentials from the host credential service", async () => {
  const { calls, llm } = fakeLlm();
  const credentials = {
    async resolve(ref) {
      if (ref === "CODEARTS_AK") return { value: "AK" };
      if (ref === "CODEARTS_SK") return { value: "SK" };
      return undefined;
    },
  };
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [["credentials", credentials]],
  });
  const originalFetch = globalThis.fetch;
  let attempted = 0;
  // Offline transport: the point is that discovery tried at all, which only
  // happens when the credential-store key pair reaches `fetchModels`. Before
  // this fix the adapter stayed on the hint while the real models were already
  // reachable ("保存了，但没有模型列表").
  globalThis.fetch = async () => {
    attempted += 1;
    throw new Error("offline");
  };
  try {
    await apply(ctx, { autoCheckin: false, baseURL: "http://127.0.0.1:9" });
    const models = await calls.adapter.listModels();
    assert.ok(attempted > 0, "discovery issued a request");
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "connect-required");
  } finally {
    globalThis.fetch = originalFetch;
    for (const cleanup of cleanups) cleanup();
  }
});

test("DSH: discovery ignores opencode's auth.json (not this host's credential store)", async () => {
  // A DSH-only host may share the machine with opencode; its stored
  // /connect credentials must not silently drive DSH discovery.
  const authDir = join(process.env.HOME, ".local", "share", "opencode");
  mkdirSync(authDir, { recursive: true });
  const authFile = join(authDir, "auth.json");
  writeFileSync(
    authFile,
    JSON.stringify({
      codearts: { type: "api", key: "SK", metadata: { ak: "AK" } },
    }),
  );

  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({ llm });
  const originalFetch = globalThis.fetch;
  let attempted = 0;
  globalThis.fetch = async () => {
    attempted += 1;
    throw new Error("offline");
  };
  try {
    await apply(ctx, { autoCheckin: false, baseURL: "http://127.0.0.1:9" });
    assert.equal(attempted, 0, "no discovery request without DSH credentials");
    assert.equal((await calls.adapter.listModels())[0].id, "connect-required");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(authFile, { force: true });
    for (const cleanup of cleanups) cleanup();
  }
});

test("DSH: a stored key pair yields the real model list (end-to-end discovery)", async () => {
  const { calls, llm } = fakeLlm();
  const credentials = {
    async resolve(ref) {
      if (ref === "CODEARTS_AK") return { value: "AK" };
      if (ref === "CODEARTS_SK") return { value: "SK" };
      return undefined;
    },
  };
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [["credentials", credentials]],
  });

  const json = (value) =>
    new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const originalFetch = globalThis.fetch;
  let chatBody = "";
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("/api/v2/chat/completions")) {
      const request = input instanceof Request ? input : new Request(url, init);
      chatBody = await request.text();
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.includes("/agent-center/agents/useragents")) {
      return json({ agents: [{ agent_id: "a1", supported_clients: ["CLI"] }] });
    }
    if (url.includes("/agent-center/agents/detail")) {
      return json({
        gpts: {
          models: [
            {
              model_alias: "glm-5.3-flash",
              model_name: "GLM-5.3-Flash",
              model_parameters: {
                context_window: 200000,
                max_tokens: 32000,
                supports_images: true,
              },
            },
          ],
        },
      });
    }
    if (url.includes("/v1/model/thinking-variants")) {
      return json({
        variants: { "glm-5.3-flash": { strengths: ["low", "high"] } },
      });
    }
    throw new Error(`unexpected request: ${url}`);
  };

  try {
    await apply(ctx, {
      autoCheckin: false,
      baseURL: "https://gateway.example",
    });

    const models = await calls.adapter.listModels();
    assert.deepEqual(
      models.map((model) => model.id),
      ["glm-5.3-flash"],
    );
    assert.equal(models[0].name, "GLM-5.3-Flash");
    assert.deepEqual(models[0].inputModalities, ["text", "image"]);

    // Per the adapter contract, `resolveModel` carries the request-side window
    // and the ordered effort ids.
    const resolved = await calls.adapter.resolveModel(
      "codearts",
      "glm-5.3-flash",
    );
    assert.equal(resolved.context.contextWindow, 200000);
    assert.deepEqual(
      resolved.reasoning.efforts.map((effort) => effort.id),
      ["low", "high"],
    );

    // A selected gear reaches the gateway as the top-level `reasoning_effort`.
    const stream = calls.adapter.stream({
      model: "glm-5.3-flash",
      reasoningEffort: "high",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    assert.equal((await stream.next()).done, false);
    assert.equal(JSON.parse(chatBody).reasoning_effort, "high");
  } finally {
    globalThis.fetch = originalFetch;
    for (const cleanup of cleanups) cleanup();
  }
});

test("DSH: discovery re-runs when the credential service becomes active", async () => {
  const { calls, llm } = fakeLlm();
  const credentials = {
    ready: false,
    async resolve(ref) {
      if (!this.ready) return undefined;
      if (ref === "CODEARTS_AK") return { value: "AK" };
      if (ref === "CODEARTS_SK") return { value: "SK" };
      return undefined;
    },
  };
  const { ctx, cleanups } = fakeCtx({
    llm,
    services: [["credentials", credentials]],
  });
  const injected = [];
  ctx.inject = (deps, callback) => {
    injected.push({ deps, callback });
    return () => {};
  };
  const originalFetch = globalThis.fetch;
  let attempted = 0;
  globalThis.fetch = async () => {
    attempted += 1;
    throw new Error("offline");
  };
  try {
    await apply(ctx, { autoCheckin: false, baseURL: "http://127.0.0.1:9" });
    // The store had not loaded when the plugin activated, so no discovery ran:
    // that is the boot race that leaves the provider on the hint.
    assert.deepEqual(injected[0].deps, ["credentials"]);
    assert.equal(attempted, 0);
    assert.equal(calls.replaces, 1, "the boot inventory was announced once");

    // The service finishes loading; the dependency callback re-reads it.
    credentials.ready = true;
    injected[0].callback();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(
      attempted > 0,
      "discovery ran with the activated credential service",
    );
    // Whatever the offline discovery falls back to (the last good list when a
    // previous test populated it), the callback reached the discovery path.
    assert.ok(calls.replaces >= 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const cleanup of cleanups) cleanup();
  }
});

test("DSH: every Config field is volatile (the settings namespace depends on it)", () => {
  const dict = Config.dict ?? {};
  assert.deepEqual(Object.keys(dict).sort(), [
    "ak",
    "autoCheckin",
    "baseURL",
    "compressImages",
    "describeImages",
    "sk",
  ]);
  assert.equal(dict.ak.meta.role, "secret");
  assert.equal(dict.sk.meta.role, "secret");
  // DSH projects `volatileForm()` into the settings namespace: an all-static
  // Config yields an empty form, no namespace, and therefore no provider row on
  // the Models page — the "settings has nowhere to type AK/SK" bug.
  for (const [key, field] of Object.entries(dict)) {
    assert.equal(field.meta?.volatile, true, `${key} must be volatile`);
  }
});

test("DSH: live (Volatile) config fields are unwrapped before use", async () => {
  const { calls, llm } = fakeLlm();
  const { ctx, cleanups } = fakeCtx({ llm });
  const ref = (value) => ({ get: () => value });

  await apply(ctx, {
    autoCheckin: ref(false),
    compressImages: ref(false),
    describeImages: ref(false),
    baseURL: ref("http://gateway.example"),
  });
  for (const cleanup of cleanups) cleanup();

  // A Volatile read as a plain object would stringify to "[object Object]";
  // the descriptor proves the snapshot went through `get()`.
  assert.equal(calls.entries[0].defaultBaseURL, "http://gateway.example");
});
