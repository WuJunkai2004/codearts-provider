/**
 * OpenAI-compatible SSE → DSH `StreamChunk` translation.
 *
 * DSH streams structured chunks rather than text: a block is opened with
 * `block-start`, deltas follow, and the block is closed with `block-end`
 * carrying the assembled block. This keeps that contract while tolerating
 * the gateway's quirks (missing role, interleaved reasoning, fragmented tool
 * calls, `[DONE]` without a finish chunk).
 *
 * Blocks are accumulated per logical block and closed only once the stream
 * ends. DSH's assembler ignores every delta that arrives after a block's
 * `block-end`, so closing a block early (e.g. when reasoning switches to
 * text) would silently drop the rest of that block — and reusing the same
 * index for a second block would drop it entirely. Each new block therefore
 * gets the next index in first-seen order, and a provider tool-call index maps
 * to exactly one block for the whole stream.
 */

/** One parsed SSE `data:` payload of a chat-completions stream. */
interface ChatChunk {
  choices?: ReadonlyArray<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ReadonlyArray<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  } | null;
}

/** The subset of `StreamChunk` this adapter emits (structurally compatible). */
export type DshStreamChunk =
  | {
      type: "block-start";
      index: number;
      blockType: "text" | "reasoning" | "tool-call";
    }
  | { type: "text-delta"; index: number; text: string }
  | { type: "reasoning-delta"; index: number; text: string }
  | {
      type: "tool-call-delta";
      index: number;
      id: string;
      name?: string;
      argumentsDelta: string;
    }
  | { type: "block-end"; index: number; block: unknown }
  | { type: "usage"; usage: unknown }
  | { type: "finish"; reason: unknown };

/** Mutable accumulator for one open block. */
interface OpenBlock {
  readonly kind: "text" | "reasoning" | "tool-call";
  readonly index: number;
  text: string;
  id: string;
  name: string;
  args: string;
}

/** Splits an SSE byte stream into `data:` payload strings. */
export async function* readSseData(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.startsWith("data:")) yield line.slice(5).trim();
        newline = buffer.indexOf("\n");
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) yield tail.slice(5).trim();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Maps one OpenAI usage object onto DSH's `TokenUsage`.
 *
 * DSH counts are DISJOINT: `inputTokens` is uncached input only, with cache
 * hits reported separately. OpenAI-compatible gateways fold cache hits into
 * `prompt_tokens`, so subtract them back out or every cached token is billed
 * twice by the consumer.
 */
function mapUsage(usage: NonNullable<ChatChunk["usage"]>): unknown {
  const promptTokens = usage.prompt_tokens ?? 0;
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const out: Record<string, unknown> = {
    inputTokens: Math.max(0, promptTokens - cachedTokens),
    outputTokens: usage.completion_tokens ?? 0,
  };
  if (usage.total_tokens !== undefined) out.totalTokens = usage.total_tokens;
  if (cachedTokens > 0) out.cacheReadTokens = cachedTokens;
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens;
  if (reasoningTokens !== undefined) out.reasoningTokens = reasoningTokens;
  return out;
}

/** Terminal reason for a stream that carried no content blocks at all. */
const EMPTY_RESPONSE_REASON = {
  kind: "error",
  failure: {
    code: "EMPTY_RESPONSE",
    message: "CodeArts completed the request without returning any content",
  },
};

/**
 * Translates a chat-completions SSE stream into DSH chunks.
 *
 * Every block stays open until the end of the stream, so interleaved deltas
 * (reasoning/text/tool calls) all reach their own accumulator. `block-end`
 * carries the fully assembled block, and the terminal `finish` comes last —
 * nothing is emitted after it.
 */
export async function* translateChatSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<DshStreamChunk> {
  const blocks: OpenBlock[] = [];
  const toolBlocks = new Map<string, OpenBlock>();
  let textBlock: OpenBlock | undefined;
  let reasoningBlock: OpenBlock | undefined;
  let lastToolKey: string | undefined;
  let nextIndex = 0;
  let usage: unknown;
  let hasUsage = false;
  let finishReason: string | null = null;

  const open = (kind: OpenBlock["kind"]): OpenBlock => {
    const block: OpenBlock = {
      kind,
      index: nextIndex++,
      text: "",
      id: "",
      name: "",
      args: "",
    };
    blocks.push(block);
    return block;
  };

  for await (const payload of readSseData(body)) {
    if (!payload) continue;
    // `[DONE]` is not necessarily the last line: some providers append a
    // trailing usage-only chunk. Keep reading to EOF so it is not lost.
    if (payload === "[DONE]") continue;
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(payload) as ChatChunk;
    } catch {
      continue;
    }
    if (chunk.usage) {
      usage = mapUsage(chunk.usage);
      hasUsage = true;
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta;

    if (delta?.reasoning_content) {
      if (!reasoningBlock) {
        reasoningBlock = open("reasoning");
        yield {
          type: "block-start",
          index: reasoningBlock.index,
          blockType: "reasoning",
        };
      }
      reasoningBlock.text += delta.reasoning_content;
      yield {
        type: "reasoning-delta",
        index: reasoningBlock.index,
        text: delta.reasoning_content,
      };
    }

    if (delta?.content) {
      if (!textBlock) {
        textBlock = open("text");
        yield {
          type: "block-start",
          index: textBlock.index,
          blockType: "text",
        };
      }
      textBlock.text += delta.content;
      yield { type: "text-delta", index: textBlock.index, text: delta.content };
    }

    for (const call of delta?.tool_calls ?? []) {
      // A stable key per provider tool call. The provider index is the normal
      // case; the id fallback covers providers that omit it, and an id-less
      // continuation reuses the last block.
      let key: string;
      if (call.index !== undefined) key = `index:${call.index}`;
      else if (call.id) key = `id:${call.id}`;
      else key = lastToolKey ?? "anonymous";
      lastToolKey = key;

      let block = toolBlocks.get(key);
      if (!block) {
        block = open("tool-call");
        toolBlocks.set(key, block);
        yield {
          type: "block-start",
          index: block.index,
          blockType: "tool-call",
        };
      }
      if (call.id) block.id = call.id;
      if (call.function?.name) block.name = call.function.name;
      const argumentsDelta = call.function?.arguments ?? "";
      block.args += argumentsDelta;
      yield {
        type: "tool-call-delta",
        index: block.index,
        // DSH's delta contract requires an id; a provider that sends it on a
        // later fragment overwrites this placeholder in the assembler.
        id: block.id || `call-${block.index}`,
        name: block.name || undefined,
        argumentsDelta,
      };
    }

    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  // Close every block once, in first-seen order. Reusing an index or emitting
  // a second block under one index would be discarded by DSH's assembler.
  for (const block of blocks) {
    const assembled =
      block.kind === "text"
        ? { type: "text", text: block.text }
        : block.kind === "reasoning"
          ? { type: "reasoning", text: block.text }
          : {
              type: "tool-call",
              id: block.id || `call-${block.index}`,
              name: block.name,
              arguments: block.args,
            };
    yield { type: "block-end", index: block.index, block: assembled };
  }

  // Usage is deferred to the terminal position so a trailing usage-only chunk
  // still lands before `finish` (and a mid-stream usage chunk cannot be lost).
  if (hasUsage) yield { type: "usage", usage };

  // An empty completion is a retryable error in DSH, not a silent success.
  if (blocks.length === 0) {
    yield { type: "finish", reason: EMPTY_RESPONSE_REASON };
    return;
  }

  yield { type: "finish", reason: finishFrom(finishReason) };
}

/** Maps an OpenAI `finish_reason` onto the DSH `FinishReason` union. */
export function finishFrom(reason: string | null): unknown {
  switch (reason) {
    case "tool_calls":
    case "function_call":
      return { kind: "tool-calls" };
    case "length":
      return { kind: "max-tokens" };
    default:
      return { kind: "stop" };
  }
}
