/**
 * DeepSeek Harness host for the CodeArts provider.
 *
 * Why this file exists: DSH's Loader imports the module named by a patch entry
 * and calls `unwrapExports()`, which prefers `default`. This package's default
 * is the opencode plugin (`{ id, server, setup }`), so the DSH plugin is an
 * *additional* member of that same object — `apply` — re-exported by
 * `src/index.ts`. The opencode contract is untouched.
 *
 * Why there is no `@deepseek-ai/*` import here: this module is bundled into
 * `dist/index.js`, which opencode users load in an environment that has no DSH
 * packages, so a static import would be an immediate `ERR_MODULE_NOT_FOUND`.
 * A dynamic one is no better: a profile-installed copy cannot resolve the
 * host's packages either, because bare specifiers resolve from the plugin's own
 * `node_modules`. The adapter below is therefore a plain object that satisfies
 * `LlmAdapter` structurally — `registerAdapter` only calls `providerInfo`,
 * `providerRetryPolicy`, `prepareCall`, `listModels`, `imageRequestTarget` and
 * `stream`, and never checks `instanceof`.
 *
 * The host adapter is the DSH counterpart of `src/v2/index.ts`: same tags, same
 * order, same helpers from `utils/` — only the seam differs. opencode hands the
 * plugin a built `Request`; DSH asks the adapter to build it, so signing and
 * response guarding happen inside `stream()` here instead of via hooks.
 */

import { randomSessionId, signNativeRequest } from "../utils/signer.js";
import Schema from "@deepseek-ai/schemastery";
import { guardChatResponse, isInferHubModerationError } from "../utils/sse.js";
import { fetchModels, hintModelInfo, toModelInfo } from "../utils/models.js";
import { autoCheckin } from "../utils/welfare.js";
import { detectLangZH } from "../utils/i18n.js";
import { PROVIDER_ID } from "../utils/constants.js";
import { resolveBase, resolveDirectCreds } from "../utils/credentials.js";
import { translateChatSse, type DshStreamChunk } from "./sse.js";

/** Model-refresh / welfare heartbeat, same cadence as the opencode plugin. */
const REFRESH_INTERVAL_MS = 60_000;

/**
 * Stable fallback for requests DSH does not stamp with a session id (auxiliary
 * one-shot calls). Each distinct `user-session-id` consumes one of the
 * gateway's three session slots for ~60-75s, so minting a fresh id per call
 * would exhaust them; the loop-built conversation requests do carry their own.
 */
const FALLBACK_SESSION_ID = randomSessionId();

/**
 * Row id in the profile patch (`cordis.patch.yml`); DSH keys settings
 * namespaces by that id, and the Models page binds a provider card to the
 * namespace its descriptor names. `resolveSettingsNs()` still verifies it
 * against the live directory.
 */
const SETTINGS_NS = "codearts-provider";

/** Provider group label; the gateway catalog is not localized, this is ours. */
const DISPLAY_NAME_EN = "Huawei CodeArts";
const DISPLAY_NAME_ZH = "华为云 CodeArts";

/**
 * Placeholder model shown while no AK/SK is stored. The opencode text says
 * "/connect", which DSH has no equivalent of, so the DSH half names the real
 * seat: Settings → Models → the Huawei CodeArts row.
 */
const HINT_NAME_EN =
  "Not connected — enter AK/SK in Settings → Models → Huawei CodeArts";
const HINT_NAME_ZH = "未连接 — 请在 设置 → 模型 → 华为云 CodeArts 中填写 AK/SK";

/** The parts of the DSH context this plugin uses. */
export interface DshContext {
  /** Service lookup that does not require an `inject` declaration. */
  get?(name: string): unknown;
  /**
   * Cordis dependency callback: runs once the named services are ACTIVE.
   *
   * `get(name)` returns a service as soon as it is registered, which on the
   * boot path can be before it finished loading (the credential store reads
   * `.credentials.yaml` asynchronously). Reading a reference at that moment
   * yields nothing, so discovery must also ride this callback instead of
   * relying on the 60 s refresh.
   */
  inject?(deps: string[], callback: (ctx?: unknown) => unknown): unknown;
  llm?: unknown;
  credentials?: {
    /**
     * Reference space: the Models settings page writes one credential per
     * declared name (`CODEARTS_AK`, `CODEARTS_SK`, plus the derived
     * `<PROVIDER>_API_KEY`). Values must be re-read per call — the service
     * forbids caching across operations.
     */
    resolve?(
      ref: string,
    ): Promise<{ value: string; source?: string } | undefined>;
  };
  effect?(fn: () => unknown): unknown;
  on?(
    event: string,
    listener: (payload: any, next: () => unknown) => unknown,
  ): unknown;
  logger?: { error?(error: unknown): void; warn?(message: string): void };
}

/** A live Config field as DSH delivers it: `.volatile()` fields arrive as
 *  `Volatile` references (`get()`), plain hosts pass the value itself. */
export type LiveField<T> = T | { get(): T | undefined };

/** Plugin configuration passed from the Cordis patch. */
export interface DshConfig {
  readonly ak?: LiveField<string>;
  readonly sk?: LiveField<string>;
  readonly baseURL?: LiveField<string>;
  readonly autoCheckin?: LiveField<boolean>;
  readonly compressImages?: LiveField<boolean>;
  readonly describeImages?: LiveField<boolean>;
}

/**
 * The Config schema DSH requires for a settings surface.
 *
 * Every field is `.volatile()`. That is the documented contract, not a
 * preference — see "Adding a settings page"
 * (https://deepseek-harness.github.io/deepseek-harness/en/reference/cookbook/adding-a-settings-card.md):
 * "Declare live fields in the plugin Config schema"; "Ordinary fields stay out
 * of the settings schema". The settings service projects `volatileForm()`,
 * which is empty for an all-static Config, so such a namespace never reaches
 * `settings.describe()`. The Models page then cannot resolve the provider's
 * `settingsNs`, marks the row unconfigured, and drops it entirely
 * (`state.namespaces.get(entry.settingsNs) === undefined` → `return null` in
 * ui-settings-models) — a non-volatile Config is invisible in Settings even
 * though the provider is registered and serving.
 *
 * Values arrive as `Volatile<T>` references; `live()` unwraps them. `ak`/`sk`
 * also carry `role('secret')`, so a form renders write-only inputs and no value
 * crosses the wire.
 */
export const Config = Schema.object({
  baseURL: Schema.string()
    .volatile()
    .description("网关地址，可带或不带 /api/v2"),
  ak: Schema.string()
    .role("secret")
    .volatile()
    .description("华为云 Access Key"),
  sk: Schema.string()
    .role("secret")
    .volatile()
    .description("华为云 Secret Key"),
  autoCheckin: Schema.boolean()
    .default(true)
    .volatile()
    .description("每日自动签到"),
  compressImages: Schema.boolean()
    .default(false)
    .volatile()
    .description(
      "发送前让宿主重编码图片（有 alpha 用 WebP，否则 JPEG；质量阶梯 85/75/60，取 60）",
    ),
  describeImages: Schema.boolean()
    .default(false)
    .volatile()
    .description("超过水位时用识图模型描述旧轮图片"),
});

/** Reads one live Config field (unwraps a `Volatile` reference). */
function live<T>(value: LiveField<T> | undefined): T | undefined {
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { get?: unknown }).get === "function"
  ) {
    return (value as { get(): T | undefined }).get();
  }
  return value as T | undefined;
}

/**
 * Credential reference names this provider reads.
 *
 * They are declared to the host through `nativeAuth.env`, which is what makes
 * the Models settings page render one secret input per name. The provider's
 * derived `<PROVIDER>_API_KEY` field is left unused: this provider needs the
 * AK/SK pair, not one opaque key.
 */
const AK_REF = "CODEARTS_AK";
const SK_REF = "CODEARTS_SK";

/** Model metadata this host publishes per route. */
interface ModelInfo {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly inputModalities?: readonly string[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

/**
 * `resolveModel`'s answer. `context` carries the request-side window and
 * `reasoning` the ordered effort ids the route accepts — both are part of the
 * LLM adapter contract (`LlmResolvedModelInfo`), not of the list shape.
 */
interface ResolvedModelInfo extends ModelInfo {
  readonly context?: { contextWindow: number };
  readonly reasoning?: {
    readonly efforts: readonly { id: string; name: string }[];
    readonly defaultEffort?: string;
  };
}

/** The subset of `GenerateOptions` this adapter reads. */
interface GenerateOptionsLike {
  readonly model: string;
  readonly messages: readonly unknown[];
  readonly system?: string;
  readonly tools?: readonly {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  }[];
  readonly temperature?: number;
  readonly stop?: readonly string[];
  /** The selected reasoning-effort id (one of `resolveModel().reasoning`). */
  readonly reasoningEffort?: string;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
}

/** The `LlmAdapter` members DSH calls, satisfied structurally. */
interface LlmAdapterLike {
  providerInfo(provider: string): { id: string; name: string };
  providerRetryPolicy(provider: string): unknown;
  imageRequestPricing(provider: string, model: string): undefined;
  imageRequestTarget(
    provider: string,
    model: string,
    image: { width?: number; height?: number },
  ): ImageRequestTarget;
  listModels(provider: string): Promise<readonly ModelInfo[]>;
  resolveModel(provider: string, model: string): Promise<ResolvedModelInfo>;
  prepareCall(
    provider: string,
    model: string,
  ): Promise<{
    model: ResolvedModelInfo;
    stream: (options: GenerateOptionsLike) => AsyncIterable<DshStreamChunk>;
  }>;
  stream(options: GenerateOptionsLike): AsyncIterable<DshStreamChunk>;
}

/** The registration handle: withdraw on call, atomically swap routes on
 *  `replace` (which is also what publishes `llm/adapters-updated`). */
interface AdapterHandleLike {
  (): void;
  replace(providers: string[]): void;
}

interface LlmRuntimeLike {
  registerAdapter(
    providers: string[],
    adapter: LlmAdapterLike,
  ): AdapterHandleLike;
  registerConfigurableProviders(
    entries: readonly Record<string, unknown>[],
  ): unknown;
}

/** Resolves AK/SK: config → env → DSH credential service (best effort). */
async function resolveCredentials(
  ctx: DshContext,
  config: DshConfig,
): Promise<{ ak: string; sk: string } | null> {
  const direct = resolveDirectCreds({}, {
    ak: live(config.ak),
    sk: live(config.sk),
  } as never);
  if (direct) return direct;
  // The Models settings page writes one secret per declared native-auth name;
  // read both, per call (the credential service forbids caching). `ctx.get` is
  // the optional-service lookup: this plugin declares only `llm` in `inject`,
  // and a bare `ctx.credentials` would throw on a host that never injected it.
  let credentials: DshContext["credentials"] | undefined;
  try {
    credentials = (ctx.get?.("credentials") ?? undefined) as
      DshContext["credentials"] | undefined;
  } catch {
    credentials = undefined;
  }
  try {
    const [ak, sk] = await Promise.all([
      credentials?.resolve?.(AK_REF),
      credentials?.resolve?.(SK_REF),
    ]);
    if (ak?.value && sk?.value) return { ak: ak.value, sk: sk.value };
  } catch {
    // credential service unavailable — fall through
  }
  return null;
}

/**
 * Picks the settings namespace the Loader actually registered for this row.
 *
 * The descriptor's `settingsNs` is only a key into the Models page's namespace
 * map: a wrong value does not break the card (it is dispatched by the route
 * id), but it would make the page treat the provider as unconfigured and hide
 * the card's namespace-bound facts. A row inserted through a `cordis:include`
 * group may be keyed with that group's prefix, so prefer the exact id, then the
 * suffixed form, then the plain id (the settings provider is optional, so its
 * absence must not fail the plugin).
 */
function resolveSettingsNs(ctx: DshContext): string {
  let names: string[] = [];
  try {
    const settings = ctx.get?.("settings") as
      { describe?(): readonly { ns?: unknown }[] } | undefined;
    const described = settings?.describe?.();
    if (Array.isArray(described)) {
      names = described.map((entry) => String(entry?.ns ?? ""));
    }
  } catch {
    // no settings provider (or a service without describe) — use the row id
  }
  if (names.includes(SETTINGS_NS)) return SETTINGS_NS;
  return names.find((name) => name.endsWith(`:${SETTINGS_NS}`)) ?? SETTINGS_NS;
}

/** The parts of the durable attachment service an outbound request needs.
 *  Images live in the host store, not in the message: the adapter projects one
 *  request version and inlines it as a data URL, which is the only image shape
 *  the gateway accepts. */
interface AttachmentsLike {
  readImageRequest?(
    ref: unknown,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<{ data: Uint8Array; mediaType?: string }>;
}

/** DSH's request projection target (`ImageRequestTarget`): the exact fields the
 *  attachment service validates before deriving a request version. */
interface ImageRequestTarget {
  readonly width: number;
  readonly height: number;
  /** Encoded-byte budget before base64 expansion. */
  readonly maxBytes: number;
}

/** Fallback byte budget for a ref that does not carry its own size. */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Compression-mode budget. The host encodes through its 85/75/60 quality
 * ladder and takes the first result within `maxBytes`; a budget this small is
 * unreachable for a real image, so the ladder is exhausted and the smallest
 * encoding (quality 60) becomes the answer. The host picks the codec: WebP
 * when the source keeps an alpha channel, JPEG otherwise.
 */
const COMPRESSED_IMAGE_MAX_BYTES = 1024;

/** The durable ref always carries intrinsic dimensions; the fallbacks only
 *  keep a malformed ref from producing a zero-sized (invalid) target. */
function imageRequestTargetFor(
  attachment: {
    readonly width?: number;
    readonly height?: number;
    readonly bytes?: number;
  },
  compress: boolean,
): ImageRequestTarget {
  const width = Math.max(1, attachment.width ?? 2048);
  const height = Math.max(1, attachment.height ?? 2048);
  if (!compress) {
    // Pass-through: intrinsic dimensions plus the source's own byte length is
    // the base-class target, so the host only re-encodes a picture that is
    // already larger than the body cap.
    return {
      width,
      height,
      maxBytes: Math.max(1, attachment.bytes ?? IMAGE_MAX_BYTES),
    };
  }
  return { width, height, maxBytes: COMPRESSED_IMAGE_MAX_BYTES };
}

/**
 * Converts one DSH message (role + content blocks) to chat-completions.
 *
 * `image` blocks are durable attachment references: the bytes are read from the
 * attachment service and inlined as `image_url` data URLs, the shape the
 * gateway's multimodal models accept. An `offloaded` block is a placeholder for
 * an image the host already evicted, so it is skipped rather than sent as an
 * empty part. A request that needs an image on a host without the attachment
 * service fails loudly — dropping it silently would answer about the wrong
 * content.
 */
async function convertMessage(
  message: unknown,
  attachments: AttachmentsLike | undefined,
  signal: AbortSignal | undefined,
  compressImages: boolean,
): Promise<Record<string, unknown>> {
  const record = message as {
    readonly role?: string;
    readonly content?: readonly {
      readonly type?: string;
      readonly text?: string;
      readonly id?: string;
      readonly name?: string;
      readonly arguments?: string;
      readonly offloaded?: boolean;
      readonly attachment?: {
        readonly attachmentId?: string;
        readonly mediaType?: string;
        readonly width?: number;
        readonly height?: number;
      };
    }[];
    readonly toolCallId?: unknown;
  };
  const role = record.role ?? "user";
  const parts: Record<string, unknown>[] = [];
  const toolCalls: Record<string, unknown>[] = [];
  for (const block of record.content ?? []) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text ?? "" });
    } else if (block.type === "image") {
      if (block.offloaded === true || block.attachment === undefined) continue;
      const attachment = block.attachment;
      if (typeof attachments?.readImageRequest !== "function") {
        throw new Error(
          "CodeArts 无法发送图片：宿主的附件服务不可用（ctx.get('attachments')）",
        );
      }
      const projected = await attachments.readImageRequest(
        attachment,
        imageRequestTargetFor(attachment, compressImages),
        signal,
      );
      const mediaType =
        projected.mediaType ?? attachment.mediaType ?? "image/png";
      const base64 = Buffer.from(projected.data).toString("base64");
      parts.push({
        type: "image_url",
        image_url: { url: `data:${mediaType};base64,${base64}` },
      });
    } else if (block.type === "tool-call") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: { name: block.name, arguments: block.arguments ?? "{}" },
      });
    }
    // reasoning / file / tool-addition / tool-removal are not part of a
    // chat-completions request to this gateway.
  }
  if (role === "tool") {
    return {
      role: "tool",
      tool_call_id: String(record.toolCallId ?? ""),
      content: parts.map((p) => String(p.text ?? "")).join("\n"),
    };
  }
  const out: Record<string, unknown> = { role };
  if (toolCalls.length > 0) out.tool_calls = toolCalls;
  if (parts.length > 0) out.content = parts;
  else if (toolCalls.length === 0) out.content = [];
  return out;
}

/** Builds the OpenAI-compatible body DSH options describe. */
async function buildBody(
  options: GenerateOptionsLike,
  attachments: AttachmentsLike | undefined,
  compressImages: boolean,
): Promise<string> {
  const messages: Record<string, unknown>[] = [];
  if (options.system)
    messages.push({ role: "system", content: options.system });
  for (const message of options.messages) {
    messages.push(
      await convertMessage(
        message,
        attachments,
        options.signal,
        compressImages,
      ),
    );
  }
  const body: Record<string, unknown> = {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.stop && options.stop.length > 0) body.stop = options.stop;
  // The selected gear is an effort id; the gateway reads the TOP-LEVEL
  // `reasoning_effort` field (same mapping the opencode V2 variants produce).
  if (options.reasoningEffort !== undefined) {
    body.reasoning_effort = options.reasoningEffort;
  }
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }
  // `max_tokens` is not sent: the gateway rejects both `max_tokens` and
  // `max_completion_tokens` (`InferHub.001001005.400`); the shared body shaper
  // drops them anyway.
  return JSON.stringify(body);
}

/**
 * Cordis entry point. This module's top level must stay free of host packages,
 * so activation is async and awaited here: a boot failure rejects to the host's
 * activation path, where it is reported, instead of being swallowed.
 */
export async function apply(
  ctx: DshContext,
  config: DshConfig = {},
): Promise<void> {
  await boot(ctx, config);
}

async function boot(ctx: DshContext, config: DshConfig): Promise<void> {
  const llm = ctx.llm as LlmRuntimeLike | undefined;
  if (!llm) throw new Error("codearts: the llm service is not available");

  // The live fields are `Volatile` references (see `Config`). They are read
  // per use rather than snapshotted at activation: a settings write updates the
  // reference in place, and `loader/volatile-update` re-runs discovery, so a
  // config-file edit (or a form write) takes effect without a reload.
  const configOptions = (): Record<string, unknown> => ({
    baseURL: live(config.baseURL),
    ak: live(config.ak),
    sk: live(config.sk),
  });
  /**
   * Discovery options: the config fields, plus the credential service when the
   * config carries no key pair.
   *
   * `fetchModels` resolves credentials through the opencode chain (options →
   * env → `auth.json`) and knows nothing about DSH's credential store. Without
   * this, a key pair saved by the Models-page card reached the *request* path
   * (which uses `resolveCredentials`) but never the *discovery* path, so the
   * provider stayed on the `connect-required` hint while every real model was
   * already reachable — the "保存了，但没有模型列表" symptom.
   *
   * `storedAuth: false` is deliberate: opencode's `auth.json` is not this
   * host's credential store, and DSH keeps secrets cordis-native. Only the
   * plugin config, env, and the host credential service feed discovery.
   */
  const discoveryOptions = async (): Promise<Record<string, unknown>> => {
    const options = configOptions();
    if (options.ak === undefined || options.sk === undefined) {
      const creds = await resolveCredentials(ctx, config).catch(() => null);
      if (creds) {
        options.ak = creds.ak;
        options.sk = creds.sk;
      }
    }
    return options;
  };
  const langZH = detectLangZH();
  const displayName = langZH ? DISPLAY_NAME_ZH : DISPLAY_NAME_EN;
  const hintName = langZH ? HINT_NAME_ZH : HINT_NAME_EN;
  const settingsNs = resolveSettingsNs(ctx);

  // Same inventory the opencode transform publishes, in the same shape.
  const inventory: { models: readonly Record<string, unknown>[] } = {
    models: [],
  };

  const buildModels = (
    discovered: Awaited<ReturnType<typeof fetchModels>>["models"],
  ): Record<string, unknown>[] =>
    discovered && discovered.length > 0
      ? discovered.map((m) => toModelInfo(m))
      : [{ ...hintModelInfo(), name: hintName }];

  const toModel = (model: Record<string, unknown>): ModelInfo => {
    const capabilities = model.capabilities as
      { input?: readonly string[] } | undefined;
    const limit = model.limit as
      { context?: number; output?: number } | undefined;
    return {
      provider: PROVIDER_ID,
      id: String(model.id ?? ""),
      name: String(model.name ?? model.id ?? ""),
      inputModalities: capabilities?.input ?? ["text"],
      contextWindow: limit?.context,
      maxTokens: limit?.output,
    };
  };

  /**
   * `resolveModel`'s answer: the selectable metadata plus the per-call fields
   * the LLM adapter contract asks for — `context` (the request-side window) and
   * `reasoning` (the ordered effort ids this route accepts). Without `context`
   * the host has no window for the route, and without `reasoning` the picker
   * offers no effort menu for models the gateway does expose gears for.
   */
  const toResolved = (model: Record<string, unknown>) => {
    const base = toModel(model);
    const limit = model.limit as { context?: number } | undefined;
    const variants = (model.variants ?? []) as readonly { id?: unknown }[];
    const efforts = variants
      .map((variant) => String(variant.id ?? ""))
      .filter((id) => id.length > 0)
      .map((id) => ({ id, name: id }));
    return {
      ...base,
      ...(limit?.context === undefined
        ? {}
        : { context: { contextWindow: limit.context } }),
      ...(efforts.length === 0 ? {} : { reasoning: { efforts } }),
    };
  };

  const adapter: LlmAdapterLike = {
    providerInfo(provider) {
      return { id: provider, name: displayName };
    },

    // DSH owns retry policy; the moderation upgrade rides the request-error
    // waterfall below instead of a per-route policy.
    providerRetryPolicy() {
      return undefined;
    },

    imageRequestPricing() {
      return undefined;
    },

    /** Request projection target: native dimensions, and either the source's
     *  own size (pass-through) or the compression budget. */
    imageRequestTarget(_provider, _model, image) {
      return imageRequestTargetFor(image, live(config.compressImages) === true);
    },

    listModels() {
      return Promise.resolve(inventory.models.map(toModel));
    },

    async resolveModel(_provider, model) {
      const found = inventory.models.find(
        (candidate) => String(candidate.id ?? "") === model,
      );
      if (found) return toResolved(found);
      return { provider: PROVIDER_ID, id: model, name: model };
    },

    prepareCall(provider, model) {
      return this.resolveModel(provider, model).then((resolved) => ({
        model: resolved,
        stream: (options: GenerateOptionsLike) => this.stream(options),
      }));
    },

    /** opencode's `http.request` + `http.response` hooks, expressed as the one
     *  thing this host lets the adapter own: the request it is about to send. */
    async *stream(options: GenerateOptionsLike) {
      const credentials = await resolveCredentials(ctx, config);
      if (!credentials) {
        throw new Error(
          "CodeArts 未配置凭证：请在 设置 → 模型 → 华为云 CodeArts 中填写 AK/SK，或写入插件 config / CODEARTS_CLI_AK、CODEARTS_CLI_SK",
        );
      }
      const attachments = ctx.get?.("attachments") as
        AttachmentsLike | undefined;
      // Read the switches per request: they are live `.volatile()` Config
      // fields, so a settings-form write must apply to the next call.
      const compressImages = live(config.compressImages) === true;
      const describeImages = live(config.describeImages) === true;
      const url = `${resolveBase({}, configOptions() as never)}/api/v2/chat/completions`;
      let request = new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: await buildBody(options, attachments, compressImages),
      });
      request = await signNativeRequest(
        request,
        credentials.ak,
        credentials.sk,
        options.sessionId ?? FALLBACK_SESSION_ID,
        { compressImages, describeImages },
      );
      const response = await fetch(request, { signal: options.signal });
      // No catch here: guardChatResponse may have locked or partially consumed
      // the body, so falling back to `response` would fail with "body is
      // locked" instead of the real transport/abort error. The host normalizes
      // a thrown failure to its terminal error/aborted finish.
      const guarded = await guardChatResponse(response);
      if (!guarded.ok) {
        const text = await guarded.text().catch(() => "");
        throw new Error(
          `CodeArts request failed (${guarded.status})${text ? `: ${text.slice(0, 500)}` : ""}`,
        );
      }
      if (!guarded.body) throw new Error("CodeArts returned an empty body");
      yield* translateChatSse(guarded.body);
    },
  };

  // `replace` is the one route-set mutation point in the llm service and the
  // place it publishes `llm/adapters-updated`; the browser's model picker
  // refetches its catalog on that event, so a changed inventory reaches the
  // composer without a page reload. The adapter instance (and the requests it
  // signs) is untouched.
  const registration = llm.registerAdapter([PROVIDER_ID], adapter);
  llm.registerConfigurableProviders([
    {
      provider: PROVIDER_ID,
      displayName,
      // The settings namespace the Models page binds this card to; verified
      // against the live directory because the row may be keyed with its
      // include-group prefix.
      settingsNs,
      // Not from the built-in catalog, so the Models page must treat it as a
      // user-declared provider and render its card + edit form.
      declared: true,
      // Empty path: the card counts as configured as soon as the namespace
      // exists, so it renders in the provider list instead of hiding in "add".
      // It also makes the edit dialog address the whole Config — baseURL, AK,
      // SK and the three switches in one form.
      settingsPath: [],
      defaultBaseURL: resolveBase({}, configOptions() as never),
      baseURLEnv: ["CODEARTS_CLI_BASE_URL"],
      // The two references this provider reads. The browser half
      // (`dsh/client.js`) writes exactly these names through
      // `credentials/set`; the provider reads them in `resolveCredentials`.
      // `oauth: false` — this is a static key pair.
      nativeAuth: { env: [AK_REF, SK_REF], oauth: false },
    },
  ]);

  /** Re-read the inventory (and run the welfare check-in). Returns whether the
   *  advertised model list changed. */
  const refresh = async (): Promise<boolean> => {
    const options = await discoveryOptions();
    const { models } = await fetchModels({}, options as never, {
      storedAuth: false,
    });
    const next = buildModels(models);
    const changed = JSON.stringify(next) !== JSON.stringify(inventory.models);
    if (changed) inventory.models = next;
    if (live(config.autoCheckin) !== false) {
      const creds = await resolveCredentials(ctx, config).catch(() => null);
      if (creds) {
        await autoCheckin({
          ak: creds.ak,
          sk: creds.sk,
          base: resolveBase({}, configOptions() as never),
          lang: langZH ? "zh-cn" : "en-us",
        }).catch(() => {});
      }
    }
    return changed;
  };

  const initialOptions = await discoveryOptions();
  const { models } = await fetchModels({}, initialOptions as never, {
    storedAuth: false,
  });
  inventory.models = buildModels(models);
  // The refresh loop is installed BEFORE anything that can throw: if a boot
  // step failed after this point, a later credential (or config) arrival would
  // otherwise never be re-read — the provider would sit on the hint forever.
  // That is exactly the "重启后还是 Not connected" shape, so the loop is the one
  // invariant worth protecting.
  const announce = (): void => {
    try {
      registration.replace([PROVIDER_ID]);
    } catch {
      // A disposed registration (host reload) must not take discovery down with
      // it: the next cycle retries, and the model list stays as it was.
    }
  };
  const timer = setInterval(
    () =>
      void refresh()
        .then((changed) => {
          if (changed) announce();
        })
        .catch(() => {}),
    REFRESH_INTERVAL_MS,
  );
  ctx.effect?.(() => () => clearInterval(timer));

  // The adapter registered with an empty inventory, so the first discovery is
  // itself a topology change: announce it or a model picker that cached the
  // empty answer keeps showing nothing until the next unrelated refresh.
  announce();

  // Saving AK/SK in the Models settings page must take effect immediately: the
  // card writes through `credentials/set` (refs above), this listener re-runs
  // discovery, and `announce` then tells the picker to refetch.
  ctx.on?.("credentials/reference-updated", (ref: unknown) => {
    if (ref !== AK_REF && ref !== SK_REF) return;
    void refresh()
      .then((changed) => {
        if (changed) announce();
      })
      .catch(() => {});
  });

  // The same for a live config edit (`ak`/`sk`/`baseURL` written to
  // cordis.patch.yml or through the plugin's settings form): DSH reports it on
  // `loader/volatile-update`, documented in the settings cookbook.
  ctx.on?.("loader/volatile-update", () => {
    void refresh()
      .then((changed) => {
        if (changed) announce();
      })
      .catch(() => {});
  });

  // The boot path can activate this plugin before the credential store finished
  // reading `.credentials.yaml`, in which case `resolve()` answers nothing and
  // the inventory falls back to the hint. Re-run discovery the moment the
  // service is ACTIVE — that is the documented dependency callback, and it is
  // what turns a restart with stored keys into models immediately instead of
  // waiting for the next 60 s cycle or an unrelated re-activation.
  ctx.inject?.(["credentials"], () => {
    void refresh()
      .then((changed) => {
        if (changed) announce();
      })
      .catch(() => {});
  });

  // Retry classification on DSH's own failure waterfall: upgrade exactly the
  // gateway-wrapped moderation family, leave everything else to the host.
  ctx.on?.("agent/request-error", (payload, next) => {
    if (payload?.provider !== PROVIDER_ID) return next();
    const message = payload?.failure?.message ?? "";
    return isInferHubModerationError(message) ? { kind: "retry" } : next();
  });
}
