// The demo-video storyline, run offline end to end: real server, real
// websocket protocol, scripted model. `npm run sim:demo`
//
// What's scripted is only the model's words and tool choices. Pricing,
// readbacks, slot-finding, texts, barge-in truncation and the database are
// the real code paths.

import { ScriptedLLM } from "../src/llm/mock.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import type Anthropic from "@anthropic-ai/sdk";
import { bootInProcess } from "./inprocess.ts";
import type { SimCall } from "./twilioSim.ts";

function lastResult(req: LLMRequest): Record<string, any> {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === "user" && Array.isArray(m.content)) {
      const tr = [...m.content].reverse().find((b) => b.type === "tool_result") as Anthropic.ToolResultBlockParam | undefined;
      if (tr) return JSON.parse(String(tr.content));
    }
  }
  return {};
}

let quoteId = 0;
let options: { start: string; say: string }[] = [];
const llm = new ScriptedLLM(
  [
    // --- Call 1: Dave, from the van
    [{ tool: "draft_quote", input: { customer_name: "Sarah Chen", address: "12 Smith Street", job_title: "Swap three downlights for LEDs", labor_hours: 2, materials_cost: 90 } }],
    (req) => {
      quoteId = lastResult(req).quoteId;
      return ["Got it. Sarah's new, what's her mobile?"];
    },
    () => [{ tool: "draft_quote", input: { quote_id: quoteId, customer_phone: "555 010 0201" } }],
    (req) => {
      const r = lastResult(req);
      return [`${r.readback} I'll text it to ${r.textTo}. Send it?`];
    },
    () => [{ tool: "draft_quote", input: { quote_id: quoteId, labor_hours: 2.5 } }],
    (req) => [`No problem. New total ${String(lastResult(req).readback).split("Total ")[1]} Send it?`],
    () => ["Sending. ", { tool: "send_quote", input: { quote_id: quoteId } }],
    ["Done, it's on Sarah's phone. Anything else?"],
    ["Catch you later, Dave.", { tool: "end_call", input: {} }],
    // --- Call 2: Sarah
    ["The materials are the three LED downlights plus connectors and trim, with your markup and sales tax on that part only."],
    () => ["Lovely. ", { tool: "accept_quote", input: { quote_id: quoteId } }, { tool: "find_times", input: { quote_id: quoteId } }],
    (req) => {
      options = lastResult(req).options;
      return [`It's accepted. Dave can come ${options[0]!.say}, or ${options[1]!.say}. Which suits?`];
    },
    () => [{ tool: "book_time", input: { quote_id: quoteId, start: options[0]!.start } }],
    (req) => [`Booked for ${lastResult(req).label}. You'll get a text to confirm. Anything else?`],
    ["Thanks Sarah, bye now.", { tool: "end_call", input: {} }],
    // --- Call 3: Dave's brief
    [{ tool: "daily_brief", input: {} }],
    (req) => [`${lastResult(req).spoken} Want me to nudge Mike?`],
    [{ tool: "chase_quote", input: { quote_id: 3 } }],
    ["Done, Mike's had a friendly nudge."],
  ],
  { chunkDelayMs: 12 },
);

// A fixed weekday morning so the story reads the same whenever it is run:
// Tuesday 12 January 2027, 10:00 in New York.
const NOW = new Date("2027-01-12T15:00:00Z");
const env = await bootInProcess(llm, { ttsCps: 70, now: () => NOW });
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

async function turn(call: SimCall, who: string, text: string): Promise<void> {
  console.log(`${who}: ${text}`);
  const reply = await call.ask(text, 15000);
  console.log(cyan(`Agent: ${reply}`));
}

console.log(dim(`== Call 1: Dave calls from the van (${env.config.business.tradiePhone})`));
let call = await env.sim.call(env.config.business.tradiePhone);
console.log(cyan(`Agent: ${call.greeting}`));
await turn(call, "Dave", "Quote for Sarah Chen, 12 Smith Street. Swap three downlights for LEDs, two hours, ninety in materials.");
console.log("Dave: five five five, oh one oh, oh two oh one");
call.say("five five five, oh one oh, oh two oh one");
await call.waitForPlayed(70, 15000);
const { heard } = call.interrupt("Actually make it two and a half hours, the ceiling's high.");
console.log(dim(`   (Dave cuts in after hearing: "${heard}")`));
console.log("Dave: Actually make it two and a half hours, the ceiling's high.");
console.log(cyan(`Agent: ${(await call.reply(15000)).text}`));
await turn(call, "Dave", "Yep, send it.");
await turn(call, "Dave", "That's it, cheers.");
await call.ended();

console.log(dim(`\n== Call 2: Sarah calls the same number`));
call = await env.sim.call("+15550100201");
console.log(cyan(`Agent: ${call.greeting}`));
await turn(call, "Sarah", "Hi, yes. What's the materials line for?");
await turn(call, "Sarah", "Great, let's go ahead.");
await turn(call, "Sarah", "Tomorrow morning's perfect.");
await turn(call, "Sarah", "No, that's all, thanks!");
await call.ended();

console.log(dim(`\n== Call 3: Dave asks for his brief`));
call = await env.sim.call(env.config.business.tradiePhone);
console.log(cyan(`Agent: ${call.greeting}`));
await turn(call, "Dave", "What's on today?");
await turn(call, "Dave", "Yeah, chase Mike.");
call.hangup();

console.log(dim(`\n== Linda replies to her quote by text`));
for (const body of ["Yes please", "1"]) {
  console.log(`Linda (SMS): ${body}`);
  console.log(cyan(`Agent (SMS): ${await env.sim.sms("+15550100105", body)}`));
}

console.log(dim(`\n== Texts the app sent (logged, not sent)`));
for (const m of env.sms.sent) console.log(dim(`-> ${m.to}\n${m.body}\n`));
const q = env.store.getQuote(quoteId)!;
console.log(dim(`Sarah's quote #${q.id}: ${q.status}, total ${env.app.bo.money.written(q.totalCents)}, booked ${env.app.bo.writtenWhen(env.store.jobForQuote(q.id)!.start)}`));
await env.close();
