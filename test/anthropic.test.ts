// The real AnthropicLLM adapter, driven by the official SDK, against a
// recorded-format SSE stream served by an injected fetch (no network).

import { test } from "node:test";
import assert from "node:assert/strict";
import { AnthropicLLM } from "../src/llm/anthropic.ts";
import { AbortedError } from "../src/llm/types.ts";

function sse(events: Record<string, unknown>[], delayMs = 0): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      for (const e of events) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        controller.enqueue(enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
      }
      controller.close();
    },
  });
}

const START = {
  type: "message_start",
  message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
};

function fakeFetch(events: Record<string, unknown>[], captured: { body?: Record<string, unknown>; url?: string }, delayMs = 0): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.url = String(url);
    captured.body = JSON.parse(String(init?.body));
    const signal = init?.signal;
    const body = sse(events, delayMs);
    if (signal) signal.addEventListener("abort", () => body.cancel().catch(() => {}));
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_test" } });
  }) as typeof fetch;
}

test("AnthropicLLM streams text deltas and returns tool_use with parsed input", async () => {
  const events = [
    START,
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "One " } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "sec." } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "send_quote", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"quote_' } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'id": 6}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
  const captured: { body?: Record<string, unknown>; url?: string } = {};
  const llm = new AnthropicLLM({ apiKey: "sk-test", model: "claude-haiku-5-5", effort: "low", thinking: "disabled", maxTokens: 1024, fetch: fakeFetch(events, captured) });
  const deltas: string[] = [];
  const msg = await llm.stream(
    {
      system: [{ type: "text", text: "sys" }],
      messages: [{ role: "user", content: "send it" }],
      tools: [{ name: "send_quote", description: "d", input_schema: { type: "object", properties: { quote_id: { type: "integer" } } } }],
      signal: new AbortController().signal,
    },
    (d) => deltas.push(d),
  );
  assert.deepEqual(deltas, ["One ", "sec."]);
  assert.equal(msg.stop_reason, "tool_use");
  const tu = msg.content.find((b) => b.type === "tool_use");
  assert.ok(tu && tu.type === "tool_use");
  assert.deepEqual(tu.input, { quote_id: 6 });
  // Request shape: streaming, model, low effort, thinking off, auto prompt caching, eager tool input streaming.
  const body = captured.body!;
  assert.match(captured.url!, /\/v1\/messages$/);
  assert.equal(body.stream, true);
  assert.equal(body.model, "claude-haiku-5-5");
  assert.deepEqual(body.output_config, { effort: "low" });
  assert.deepEqual(body.thinking, { type: "disabled" });
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
  assert.equal((body.tools as { eager_input_streaming?: boolean }[])[0]!.eager_input_streaming, true);
  assert.equal(llm.supportsMidConversationSystem, true);
});

test("AnthropicLLM: aborting the signal mid-stream rejects with AbortedError and stops deltas", async () => {
  const events = [
    START,
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...Array.from({ length: 30 }, (_, i) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `w${i} ` } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 30 } },
    { type: "message_stop" },
  ];
  const ctrl = new AbortController();
  const llm = new AnthropicLLM({ apiKey: "sk-test", model: "claude-haiku-5-5", effort: "low", thinking: "adaptive", maxTokens: 512, fetch: fakeFetch(events, {}, 5) });
  const deltas: string[] = [];
  const p = llm.stream({ system: [], messages: [{ role: "user", content: "x" }], tools: [], signal: ctrl.signal }, (d) => {
    deltas.push(d);
    if (deltas.length === 3) ctrl.abort();
  });
  await assert.rejects(p, AbortedError);
  const n = deltas.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(deltas.length, n);
  assert.ok(n <= 4, `stopped promptly (${n} deltas)`);
});

test("model families: mid-conversation system messages only where supported", () => {
  const mk = (model: string) => new AnthropicLLM({ apiKey: "k", model, effort: "low", thinking: "disabled", maxTokens: 1 }).supportsMidConversationSystem;
  assert.equal(mk("claude-haiku-5-5"), true);
  assert.equal(mk("claude-sonnet-5-5"), true);
  assert.equal(mk("claude-sonnet-5"), false);
  assert.equal(mk("claude-haiku-4-5"), false);
});
