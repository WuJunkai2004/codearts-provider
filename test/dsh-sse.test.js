import { test } from "node:test";
import assert from "node:assert/strict";

const { translateChatSse } = await import("../.tsc/dsh/sse.js");

/** Builds a ReadableStream from SSE payload strings (one `data:` each). */
function sseStream(payloads, splitAt) {
  const text = payloads.map((payload) => `data: ${payload}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      if (splitAt === undefined) {
        controller.enqueue(bytes);
      } else {
        controller.enqueue(bytes.slice(0, splitAt));
        controller.enqueue(bytes.slice(splitAt));
      }
      controller.close();
    },
  });
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of translateChatSse(stream)) chunks.push(chunk);
  return chunks;
}

const delta = (value) => JSON.stringify({ choices: [{ delta: value }] });
const finish = (reason) =>
  JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] });
const done = "[DONE]";

test("sse: reasoning and text get distinct blocks, both survive to the end", async () => {
  const chunks = await collect(
    sseStream([
      delta({ reasoning_content: "think " }),
      delta({ reasoning_content: "more" }),
      delta({ content: "Hello" }),
      delta({ content: " world" }),
      delta({ content: "!" }),
      finish("stop"),
      done,
    ]),
  );

  const starts = chunks.filter((chunk) => chunk.type === "block-start");
  assert.deepEqual(
    starts.map((chunk) => [chunk.blockType, chunk.index]),
    [
      ["reasoning", 0],
      ["text", 1],
    ],
  );

  // The text deltas must keep the index allocated at block-start; DSH ignores
  // deltas for a different (or already closed) index.
  const textDeltas = chunks.filter((chunk) => chunk.type === "text-delta");
  assert.deepEqual(
    textDeltas.map((chunk) => chunk.index),
    [1, 1, 1],
  );

  const ends = chunks.filter((chunk) => chunk.type === "block-end");
  assert.deepEqual(
    ends.map((chunk) => chunk.block),
    [
      { type: "reasoning", text: "think more" },
      { type: "text", text: "Hello world!" },
    ],
  );
  assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "stop" } });
});

test("sse: interleaved tool-call deltas keep one accumulator per provider index", async () => {
  const chunks = await collect(
    sseStream([
      delta({
        tool_calls: [
          {
            index: 0,
            id: "call_a",
            function: { name: "alpha", arguments: '{"x"' },
          },
        ],
      }),
      delta({
        tool_calls: [
          {
            index: 1,
            id: "call_b",
            function: { name: "beta", arguments: '{"y"' },
          },
        ],
      }),
      // Back to call 0 after call 1 started: this is the shape that the old
      // single-open-block accumulator truncated.
      delta({
        tool_calls: [{ index: 0, function: { arguments: ":1}" } }],
      }),
      delta({
        tool_calls: [{ index: 1, function: { arguments: ":2}" } }],
      }),
      finish("tool_calls"),
      done,
    ]),
  );

  const ends = chunks.filter(
    (chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call",
  );
  assert.deepEqual(
    ends.map((chunk) => chunk.block),
    [
      {
        type: "tool-call",
        id: "call_a",
        name: "alpha",
        arguments: '{"x":1}',
      },
      {
        type: "tool-call",
        id: "call_b",
        name: "beta",
        arguments: '{"y":2}',
      },
    ],
  );
  assert.deepEqual(chunks.at(-1), {
    type: "finish",
    reason: { kind: "tool-calls" },
  });
});

test("sse: usage is disjoint and emitted before the terminal finish", async () => {
  const chunks = await collect(
    sseStream([
      JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      }),
      delta({ content: "hi" }),
      finish("stop"),
      done,
    ]),
  );

  const usageIndex = chunks.findIndex((chunk) => chunk.type === "usage");
  const finishIndex = chunks.findIndex((chunk) => chunk.type === "finish");
  assert.ok(usageIndex >= 0, "a usage chunk is emitted");
  assert.ok(usageIndex < finishIndex, "usage precedes finish");
  assert.deepEqual(chunks[usageIndex].usage, {
    inputTokens: 60, // prompt_tokens minus cached_tokens
    outputTokens: 20,
    totalTokens: 120,
    cacheReadTokens: 40,
    reasoningTokens: 5,
  });
});

test("sse: an empty completion finishes as a retryable EMPTY_RESPONSE error", async () => {
  const chunks = await collect(sseStream([finish("stop"), done]));

  assert.deepEqual(chunks, [
    {
      type: "finish",
      reason: {
        kind: "error",
        failure: {
          code: "EMPTY_RESPONSE",
          message:
            "CodeArts completed the request without returning any content",
        },
      },
    },
  ]);
});

test("sse: a payload split across transport chunks is reassembled", async () => {
  const chunks = await collect(
    sseStream(
      [
        delta({ reasoning_content: "r" }),
        delta({ content: "c" }),
        finish("length"),
        done,
      ],
      17,
    ),
  );

  assert.deepEqual(
    chunks
      .filter((chunk) => chunk.type === "block-start")
      .map((chunk) => chunk.blockType),
    ["reasoning", "text"],
  );
  assert.deepEqual(chunks.at(-1), {
    type: "finish",
    reason: { kind: "max-tokens" },
  });
  assert.equal(
    chunks.some((chunk) => chunk.type === "block-end"),
    true,
  );
});
