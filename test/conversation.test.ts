// The engine on its own: streaming, tool rounds, barge-in truncation,
// preemption, and failure handling, against the scripted model.

import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { Conversation, type SpeechSink, type ToolSpec } from "../src/agent/conversation.ts";
import { ScriptedLLM } from "../src/llm/mock.ts";
import { SpeechNormalizer } from "../src/voice/speech.ts";
import { Money } from "../src/domain/money.ts";
import { textOf, sleep } from "./helpers.ts";

function sink() {
  const sent: { token: string; last: boolean }[] = [];
  const n = new SpeechNormalizer(new Money("USD", "en-US"));
  const s: SpeechSink = {
    write: (raw) => {
      const o = n.push(raw);
      if (o) sent.push({ token: o, last: false });
      return o;
    },
    flush: () => {
      const o = n.flush();
      if (o) sent.push({ token: o, last: false });
      return o;
    },
    end: () => sent.push({ token: "", last: true }),
  };
  return { s, sent, text: () => sent.map((x) => x.token).join("") };
}

function counterTool(calls: unknown[]): ToolSpec {
  return {
    def: { name: "lookup", description: "x", input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] } },
    run: (input) => {
      calls.push(input);
      return { result: { found: true, id: input.id } };
    },
  };
}

const system: Anthropic.TextBlockParam[] = [{ type: "text", text: "test" }];

test("streams text, runs a tool, feeds the result back, ends the turn", async () => {
  const calls: unknown[] = [];
  const llm = new ScriptedLLM([["One sec. ", { tool: "lookup", input: { id: 7 } }], ["Found it: item 7 costs $12.50."]]);
  const conv = new Conversation({ llm, system, tools: [counterTool(calls)] });
  const k = sink();
  const out = await (await conv.startTurn("find item seven", k.s)).done;
  assert.equal(out.status, "completed");
  assert.deepEqual(calls, [{ id: 7 }]);
  assert.equal(k.text(), "One sec. Found it: item 7 costs twelve dollars and fifty cents.");
  assert.equal(k.sent.at(-1)!.last, true);
  assert.equal(k.sent.filter((x) => x.last).length, 1);
  // second model call saw the tool result
  const second = llm.requests[1]!.messages;
  const tr = (second.at(-1)!.content as Anthropic.ToolResultBlockParam[])[0]!;
  assert.equal(tr.type, "tool_result");
  assert.deepEqual(JSON.parse(String(tr.content)), { found: true, id: 7 });
  // history: user, assistant(text+tool_use), user(tool_result), assistant(text)
  assert.deepEqual(conv.history.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
});

test("barge-in mid-stream: generation is aborted and history keeps only what was heard", async () => {
  const llm = new ScriptedLLM(
    [["Sure. The quote for Sarah is labor two hours, one ninety; materials one oh three fifty; total two ninety nine ninety seven. Want me to send it?"], ["No worries, what's the right number?"]],
    { chunkDelayMs: 5 },
  );
  const conv = new Conversation({ llm, system, tools: [] });
  const k = sink();
  const h = await conv.startTurn("read it back", k.s);
  while (!k.text().includes("labor two")) await sleep(2); // part-way through
  const sentSoFar = k.text();
  assert.ok(sentSoFar.length < 120, sentSoFar);
  const r = await conv.interrupt("Sure the quote for Sarah is labor", 900);
  const out = await h.done;
  assert.equal(out.status, "aborted");
  assert.equal(llm.aborted, 1);
  assert.equal(r!.heard, "Sure. The quote for Sarah is labor");
  const tokensAfter = k.sent.length;
  await sleep(40);
  assert.equal(k.sent.length, tokensAfter, "no tokens after the abort");
  assert.equal(k.sent.some((x) => x.last), false, "an interrupted reply is never marked last");

  // Stored assistant turn = heard text, marked as cut off.
  assert.equal(textOf(conv.history.at(-1)!), "Sure. The quote for Sarah is labor...");
  // Next turn: model sees the caller's words and a note saying where it was cut off.
  const k2 = sink();
  await (await conv.startTurn("wait, wrong number", k2.s)).done;
  const msgs = llm.requests[1]!.messages;
  assert.equal(msgs.at(-2)!.role, "user");
  assert.equal(textOf(msgs.at(-2)!), "wait, wrong number");
  assert.equal(msgs.at(-1)!.role, "system");
  assert.match(textOf(msgs.at(-1)!), /They heard you up to: "Sure\. The quote for Sarah is labor"/);
  assert.equal(k2.text(), "No worries, what's the right number?");
});

test("barge-in after the reply finished streaming (still playing) truncates the stored reply", async () => {
  const llm = new ScriptedLLM([["You have two jobs today. Nine AM Priya, one PM Tom. Three quotes are waiting."]]);
  const conv = new Conversation({ llm, system, tools: [] });
  const k = sink();
  await (await conv.startTurn("brief me", k.s)).done; // fully generated
  await conv.interrupt("You have two jobs today nine AM Priya", 2000);
  assert.equal(textOf(conv.history.at(-1)!), "You have two jobs today. Nine AM Priya...");
});

test("a tool that already ran survives barge-in; later text does not", async () => {
  const calls: unknown[] = [];
  const llm = new ScriptedLLM([["Sending it now. ", { tool: "lookup", input: { id: 1 } }], ["Done, it's sent to Sarah, and I also noted the warranty."]], { chunkDelayMs: 5 });
  const conv = new Conversation({ llm, system, tools: [counterTool(calls)] });
  const k = sink();
  const h = await conv.startTurn("send it", k.s);
  // wait until the second round has started speaking
  while (!k.text().includes("Done,")) await sleep(2);
  await conv.interrupt("Sending it now Done", 1500);
  await h.done;
  assert.deepEqual(calls, [{ id: 1 }]);
  const roles = conv.history.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "user", "assistant"]);
  const toolUse = (conv.history[1]!.content as Anthropic.ContentBlockParam[]).find((b) => b.type === "tool_use");
  assert.ok(toolUse, "executed tool_use kept");
  assert.equal(textOf(conv.history[3]!), "Done...");
});

test("caller keeps talking before we spoke: generation is preempted and both utterances answered together", async () => {
  const llm = new ScriptedLLM([[{ delayMs: 200 }, "This never gets said."], ["Got it, Sarah Chen at 12 Smith Street, and the downlights."]]);
  const conv = new Conversation({ llm, system, tools: [] });
  const k = sink();
  const first = await conv.startTurn("quote for Sarah Chen", k.s);
  await sleep(20);
  const second = await conv.startTurn("at 12 Smith Street, three downlights", k.s);
  assert.equal((await first.done).status, "aborted");
  await second.done;
  assert.equal(k.text(), "Got it, Sarah Chen at 12 Smith Street, and the downlights.");
  // One user message holding both utterances; nothing from the aborted reply.
  const req = llm.requests[1]!.messages;
  assert.equal(req.length, 1);
  assert.equal(textOf(req[0]!), "quote for Sarah Chen at 12 Smith Street, three downlights");
});

test("invalid tool input is returned to the model as an error, not executed", async () => {
  const calls: unknown[] = [];
  const llm = new ScriptedLLM([[{ tool: "lookup", input: { id: "seven" } }], ["Sorry, which item number?"]]);
  const conv = new Conversation({ llm, system, tools: [counterTool(calls)] });
  const k = sink();
  await (await conv.startTurn("find item seven", k.s)).done;
  assert.deepEqual(calls, []);
  const tr = (llm.requests[1]!.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[])[0]!;
  assert.equal(tr.is_error, true);
  assert.match(String(tr.content), /must be an integer/);
});

test("model/API failure: caller hears a graceful line and the call carries on", async () => {
  const llm = new ScriptedLLM([[{ error: "529 overloaded" }], ["Yes, I'm here."]]);
  const conv = new Conversation({ llm, system, tools: [], fallbackLine: "Sorry, could you say that again?" });
  const k = sink();
  const out = await (await conv.startTurn("hello?", k.s)).done;
  assert.equal(out.status, "error");
  assert.equal(k.text(), "Sorry, could you say that again?");
  assert.equal(k.sent.at(-1)!.last, true);
  const k2 = sink();
  await (await conv.startTurn("are you there", k2.s)).done;
  assert.equal(k2.text(), "Yes, I'm here.");
  assert.deepEqual(llm.requests[1]!.messages.map((m) => m.role), ["user", "assistant", "user"]);
});

test("without mid-conversation system support the cut-off note goes in the user turn", async () => {
  const llm = new ScriptedLLM([["Alpha beta gamma delta epsilon zeta eta theta."], ["Okay."]], { chunkDelayMs: 5, supportsMidConversationSystem: false });
  const conv = new Conversation({ llm, system, tools: [] });
  const k = sink();
  const h = await conv.startTurn("go", k.s);
  await sleep(25);
  await conv.interrupt("Alpha beta", 300);
  await h.done;
  await (await conv.startTurn("stop", sink().s)).done;
  const last = llm.requests[1]!.messages.at(-1)!;
  assert.equal(last.role, "user");
  const blocks = last.content as Anthropic.TextBlockParam[];
  assert.match(blocks[0]!.text, /^\[Call note: The caller cut in/);
  assert.equal(blocks[1]!.text, "stop");
});
