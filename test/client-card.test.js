import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

/**
 * The client half is a browser script, not a module: it registers a lazy
 * factory into `window.__ModuleLoader__`. Running it in a VM with a tiny React
 * stub keeps the two contracts this repository owns honest — the slot cell key
 * and the credential references — without a browser.
 */
const SOURCE = readFileSync(
  new URL("../dist/client.js", import.meta.url),
  "utf8",
);

/** Minimal React stand-in: element objects plus stable-id hooks. */
function createReact() {
  let id = 0;
  return {
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props ?? {}),
          children:
            children.length === 0
              ? undefined
              : children.length === 1
                ? children[0]
                : children,
        },
      };
    },
    useId() {
      id += 1;
      return `id-${id}`;
    },
    useState(initial) {
      return [typeof initial === "function" ? initial() : initial, () => {}];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useEffect() {},
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
  };
}

/** Boot the client script and return the registration it publishes. */
function loadClient(React) {
  const registrations = [];
  const window = {
    __ModuleLoader__: {
      load(spec) {
        registrations.push(spec);
      },
    },
  };
  const require = (id) => {
    if (id === "react") return React;
    throw new Error(`unexpected require: ${id}`);
  };
  // The card bounds every Host Remote call with `setTimeout`, so the sandbox
  // needs the timers a browser provides.
  const context = vm.createContext({
    window,
    console,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(SOURCE, context, { filename: "dist/client.js" });
  assert.equal(
    registrations.length,
    1,
    "the script registers exactly one client module",
  );
  return { spec: registrations[0], plugin: registrations[0].factory(require) };
}

/** Expand function components into plain element trees (the stub renderer). */
function expand(node) {
  if (node === null || node === undefined || typeof node !== "object")
    return node;
  if (Array.isArray(node)) return node.map(expand);
  if (typeof node.type === "function") return expand(node.type(node.props));
  return {
    ...node,
    props: { ...(node.props ?? {}), children: expand(node.props?.children) },
  };
}

/** Depth-first walk over a rendered tree. */
function visit(node, fn) {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) visit(child, fn);
    return;
  }
  fn(node);
  visit(node.props?.children, fn);
}

function findAll(tree, predicate) {
  const found = [];
  visit(tree, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

function textOf(node) {
  if (node === undefined || node === null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return textOf(node.props?.children);
}

/** Let promise chains started by a handler settle. */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Wait until `predicate` holds (the card's handlers are fire-and-forget). */
async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

/** Describes both references; flips to configured after the first write. */
function fakeRemote({ configured = false, writable = true } = {}) {
  const calls = [];
  const state = { configured };
  return {
    calls,
    state,
    credentials: {
      async describe(refs) {
        calls.push(["describe", [...refs].join(",")]);
        return {
          ok: true,
          value: {
            CODEARTS_AK: { configured: state.configured, writable },
            CODEARTS_SK: { configured: state.configured, writable },
          },
        };
      },
      async set(ref, value) {
        calls.push(["set", ref, value]);
        state.configured = true;
        return { ok: true, value: undefined };
      },
      async unset(ref) {
        calls.push(["unset", ref]);
        state.configured = false;
        return { ok: true, value: undefined };
      },
    },
  };
}

/** Mount the card through the plugin's real registration path. */
function mountCard({ locale = "en", remote }) {
  const React = createReact();
  const states = [];
  const effects = [];
  let cursor = 0;
  React.useState = (initial) => {
    const index = cursor;
    cursor += 1;
    if (!(index in states)) {
      states[index] = typeof initial === "function" ? initial() : initial;
    }
    return [
      states[index],
      (next) => {
        states[index] = typeof next === "function" ? next(states[index]) : next;
      },
    ];
  };
  React.useEffect = (fn) => {
    effects.push(fn);
  };

  const { plugin } = loadClient(React);
  let component;
  const ctx = { remote };
  plugin.apply({
    locale: {
      getSnapshot: () => ({ active: locale }),
      subscribe: () => () => {},
    },
    slots: {
      inject(_slot, factory) {
        factory();
      },
      register(_options, registered) {
        component = registered;
        return () => {};
      },
    },
    remote,
  });
  assert.equal(typeof component, "function");

  return {
    state: states,
    async render() {
      cursor = 0;
      effects.length = 0;
      expand(component());
      await Promise.all(effects.map((fn) => Promise.resolve(fn())));
      // The mount effect starts an async describe; let it land before the
      // second pass so the returned tree shows the settled state.
      await flush();
      await flush();
      cursor = 0;
      effects.length = 0;
      const tree = expand(component());
      effects.length = 0;
      return tree;
    },
  };
}

function inputByPlaceholder(tree, placeholder) {
  const [input] = findAll(
    tree,
    (node) => node.type === "input" && node.props?.placeholder === placeholder,
  );
  assert.ok(input, `input with placeholder ${placeholder}`);
  return input;
}

function buttonByText(tree, text) {
  const match = findAll(
    tree,
    (node) => node.type === "button" && textOf(node).includes(text),
  );
  assert.ok(match.length > 0, `button ${text}`);
  return match[0];
}

test("client: registers the codearts-provider cell of the provider-card slot", () => {
  const { spec, plugin } = loadClient(createReact());
  assert.equal(spec.id, "opencode-codearts-provider");

  const injected = [];
  const registered = [];
  const remote = fakeRemote();
  plugin.apply({
    locale: {
      getSnapshot: () => ({ active: "en" }),
      subscribe: () => () => {},
    },
    slots: {
      inject(slot, factory) {
        injected.push({ slot, disposable: factory() });
      },
      register(options, component) {
        registered.push({ options, component });
        return () => {};
      },
    },
    remote,
  });

  assert.deepEqual(
    injected.map((entry) => entry.slot),
    ["settings.models.provider-card", "settings.models.provider-card"],
  );
  // The API Gateway reference requires the caller to declare the Remote
  // namespace it reads; an undeclared namespace is the bug that made the card's
  // save issue no request at all.
  assert.deepEqual(
    [...plugin.inject],
    ["slots", "locale", "remote", "remote.credentials"],
  );
  // Plain row id plus the cordis:include-prefixed namespace the Models page may
  // use as the keyed slot's entryKey.
  assert.deepEqual(
    registered.map((entry) => ({ ...entry.options })),
    [
      { name: "settings.models.provider-card", key: "codearts-provider" },
      {
        name: "settings.models.provider-card",
        key: "include:codearts-provider",
      },
    ],
  );
  assert.equal(typeof registered[1].component, "function");
  assert.equal(typeof injected[1].disposable, "function");
});

test("client: the card describes CODEARTS_AK and CODEARTS_SK on mount", async () => {
  const remote = fakeRemote({ configured: true });
  const { render } = mountCard({ remote });
  const tree = await render();

  assert.deepEqual(remote.calls[0], ["describe", "CODEARTS_AK,CODEARTS_SK"]);
  const status = findAll(tree, (node) => node.props?.role === "status");
  assert.equal(status.length, 1);
  assert.equal(textOf(status[0]), "Configured");
  // Write-only: the inputs never carry a value from the store.
  assert.equal(
    findAll(tree, (node) => node.type === "input").every(
      (node) => node.props.value === "",
    ),
    true,
  );
});

test("client: saving writes both references, then reports the new state", async () => {
  const remote = fakeRemote({ configured: false });
  const { render } = mountCard({ remote });
  const first = await render();

  inputByPlaceholder(first, "Access Key Id").props.onChange({
    target: { value: " AK1 " },
  });
  inputByPlaceholder(first, "Secret Access Key").props.onChange({
    target: { value: "SK1" },
  });

  const second = await render();
  buttonByText(second, "Save & connect").props.onClick();
  await waitFor(
    () => remote.calls.filter((call) => call[0] === "set").length === 2,
    "the credential write",
  );

  assert.deepEqual(
    remote.calls.filter((call) => call[0] === "set"),
    [
      ["set", "CODEARTS_AK", "AK1"],
      ["set", "CODEARTS_SK", "SK1"],
    ],
  );
});

test("client: removing clears both references", async () => {
  const remote = fakeRemote({ configured: true });
  const { render } = mountCard({ remote });
  const tree = await render();

  buttonByText(tree, "Remove credentials").props.onClick();
  await waitFor(
    () => remote.calls.filter((call) => call[0] === "unset").length === 2,
    "the credential removal",
  );

  assert.deepEqual(
    remote.calls.filter((call) => call[0] === "unset"),
    [
      ["unset", "CODEARTS_AK"],
      ["unset", "CODEARTS_SK"],
    ],
  );
});

test("client: an empty submit explains what is missing", async () => {
  const remote = fakeRemote({ configured: false });
  const { render } = mountCard({ remote });
  const tree = await render();

  buttonByText(tree, "Save & connect").props.onClick();
  const after = await render();
  assert.match(textOf(after), /Enter at least an AK or an SK/);
  assert.equal(remote.calls.filter((call) => call[0] === "set").length, 0);
});

test("client: Chinese locale renders Chinese copy", async () => {
  const remote = fakeRemote({ configured: false });
  const { render } = mountCard({ remote, locale: "zh-CN" });
  const tree = await render();

  assert.match(textOf(tree), /华为云 CodeArts 凭证/);
  assert.match(textOf(tree), /未配置/);
  buttonByText(tree, "保存并连接");
});

test("client: a missing remote service reports instead of throwing", async () => {
  const { render } = mountCard({ remote: undefined });
  const tree = await render();
  assert.match(textOf(tree), /credential service is unavailable/);
});
