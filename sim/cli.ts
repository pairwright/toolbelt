// Talk to the agent from your terminal, through the same websocket protocol
// Twilio uses, with real Claude (needs ANTHROPIC_API_KEY; costs a few cents).
//
//   npm run sim -- --as tradie          you are the business owner
//   npm run sim -- --as +15550100102    you are Mike (seeded customer)
//   npm run sim -- --as new             you are an unknown caller
//
// Type what the caller says. Typing while the agent is still "speaking"
// (replies play at ~15 characters/second, like TTS) is a barge-in: the
// simulator sends `interrupt` with the text played so far, exactly as
// ConversationRelay would.
//
// Commands: /sms <text>   text the number as this caller
//           /press 1      keypad digits
//           /texts        show texts the app has "sent"
//           /quit

import readline from "node:readline";
import { AnthropicLLM } from "../src/llm/anthropic.ts";
import { loadConfig } from "../src/config.ts";
import { bootInProcess } from "./inprocess.ts";

const args = process.argv.slice(2);
const asIdx = args.indexOf("--as");
const as = asIdx >= 0 ? args[asIdx + 1]! : "tradie";
const verbose = args.includes("--verbose");

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("Interactive mode talks to Claude, so it needs ANTHROPIC_API_KEY in .env.\nFor an offline run of the full demo flow use:  npm run sim:demo");
  process.exit(1);
}
const cfg = loadConfig();
const llm = new AnthropicLLM({ apiKey: process.env.ANTHROPIC_API_KEY, model: cfg.llm.model, effort: cfg.llm.effort, thinking: cfg.llm.thinking, maxTokens: cfg.llm.maxTokens });

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const env = await bootInProcess(llm, {
  log: (event, data) => {
    if (event === "tool.ok" || event === "tool.error" || event === "tool.invalid_input") console.log(dim(`  [${event} ${data?.tool} ${JSON.stringify(data?.input ?? data?.error ?? data?.problems ?? "")}]`));
    else if (event === "turn.done") console.log(dim(`  [first words after ${data?.firstTextMs} ms, turn ${data?.totalMs} ms]`));
    else if (event === "turn.interrupted") console.log(dim(`  [barge-in: kept "${String(data?.heard ?? "")}"]`));
    else if (verbose) console.log(dim(`  [${event} ${JSON.stringify(data)}]`));
  },
});
const from = as === "tradie" ? env.config.business.tradiePhone : as === "new" ? "+15550100999" : as;
console.log(dim(`Model ${llm.name}. Calling ${env.config.twilio.phoneNumber} from ${from}. Texts are logged, never sent.`));

const call = await env.sim.call(from);
console.log(`agent> ${call.greeting}`);
let line = "";
call.onToken = (token, last) => {
  if (!line) process.stdout.write("agent> ");
  line += token;
  process.stdout.write(token);
  if (last) {
    process.stdout.write("\n");
    line = "";
  }
};

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on("line", async (input) => {
  const text = input.trim();
  if (!text) return;
  if (text === "/quit") {
    call.hangup();
    await env.close();
    process.exit(0);
  }
  if (text === "/texts") {
    for (const m of env.sms.sent) console.log(dim(`-> ${m.to}\n${m.body}\n`));
    return;
  }
  if (text.startsWith("/press ")) return call.press(text.slice(7).trim());
  if (text.startsWith("/sms ")) {
    const reply = await env.sim.sms(from, text.slice(5));
    console.log(`sms reply> ${reply ?? "(none)"}`);
    return;
  }
  if (call.isSpeaking()) {
    const { heard } = call.interrupt();
    if (line) process.stdout.write("\n");
    line = "";
    console.log(dim(`  [you cut in after: "${heard}"]`));
  }
  call.say(text);
});
call.ended(24 * 3600_000).then(async () => {
  console.log(dim("[call ended by agent]"));
  await env.close();
  process.exit(0);
});
