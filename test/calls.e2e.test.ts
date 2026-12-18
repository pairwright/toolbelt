// End-to-end over the real HTTP server and websocket, with the local Twilio
// simulator on the other side and the scripted model standing in for Claude.

import { test } from "node:test";
import assert from "node:assert/strict";
import { startHarness, lastToolResult, textOf, TRADIE, SARAH, sleep } from "./helpers.ts";
import type { LLMRequest } from "../src/llm/types.ts";

test("tradie dictates a quote from the van; agent asks only for what's missing, reads it back, texts it", async () => {
  let quoteId = 0;
  const h = await startHarness([
    // 1. everything heard goes straight into draft_quote
    [{ tool: "draft_quote", input: { customer_name: "Sarah Chen", address: "12 Smith Street", job_title: "Swap three downlights for LEDs", labor_hours: 2, materials_cost: 90 } }],
    (req: LLMRequest) => {
      const r = lastToolResult(req);
      quoteId = r.quoteId as number;
      assert.deepEqual(r.missing, ["customer_phone"]);
      return ["Got it. Sarah's new to me, what's her mobile?"];
    },
    // 2. phone number arrives
    () => [{ tool: "draft_quote", input: { quote_id: quoteId, customer_phone: "555 010 0201" } }],
    (req: LLMRequest) => {
      const r = lastToolResult(req);
      assert.deepEqual(r.missing, []);
      return [`${r.readback} I'll text it to ${r.textTo}. Send it?`];
    },
    // 3. confirmation -> send
    () => ["Sending now. ", { tool: "send_quote", input: { quote_id: quoteId } }],
    ["Done, it's with Sarah. Anything else?"],
    // 4. goodbye
    ["No worries Dave, talk later.", { tool: "end_call", input: {} }],
  ]);
  try {
    const call = await h.sim.call(TRADIE);
    assert.equal(call.greeting, "Hey Dave. Two jobs today, two new messages. What do you need?");
    assert.match(call.twiml, /<ConversationRelay [^>]*turnDetection="true"/);
    assert.match(call.twiml, /ignoreBackchannel="true"/);
    assert.match(call.twiml, /<Parameter name="token" value="[\w-]{20,}"\/>/);

    let reply = await call.ask("Quote for Sarah Chen, 12 Smith Street, swap three downlights for LEDs, two hours, ninety in materials");
    assert.equal(reply, "Got it. Sarah's new to me, what's her mobile?");
    // The tradie agent saw the tradie tools and context, and no customer tools.
    assert.deepEqual(h.llm.requests[0]!.tools.sort(), ["block_time", "chase_quote", "daily_brief", "draft_quote", "end_call", "find_customer", "send_quote"]);
    assert.match(h.llm.requests[0]!.system, /Today's date for tools: 2027-01-12/);

    reply = await call.ask("five five five, oh one oh, oh two oh one");
    assert.equal(
      reply,
      "Quote for Sarah: Swap three downlights for LEDs. Labor, 2 hours, one hundred ninety dollars; and materials, one hundred three dollars and fifty cents, plus six dollars and forty-seven cents tax. Total two hundred ninety-nine dollars and ninety-seven cents. I'll text it to Sarah's number ending in 0 2 0 1. Send it?",
    );

    reply = await call.ask("yep send it");
    assert.equal(reply, "Sending now. Done, it's with Sarah. Anything else?");
    const text = h.sms.sent.find((m) => m.to === SARAH)!;
    assert.ok(text, "quote texted to Sarah");
    assert.match(text.body, /Hi Sarah, here's your quote from Dave at Rossi Electric/);
    assert.match(text.body, /- Labor \(2 hrs @ \$95\.00\/hr\): \$190\.00/);
    assert.match(text.body, /Total: \$299\.97/);
    assert.match(text.body, /https:\/\/toolbelt\.example\.com\/q\/[\w-]+/);
    assert.equal(h.store.getQuote(quoteId)!.status, "sent");

    reply = await call.ask("nah that's it, cheers");
    assert.equal(reply, "No worries Dave, talk later.");
    const end = await call.ended();
    assert.equal(end.type, "end");
    call.hangup();
    await sleep(50);
    const log = h.store.recentCalls(1)[0]!;
    assert.equal(log.role, "tradie");
    assert.equal(log.turns, 4);
    assert.equal(log.transcript.filter((t) => t.who === "caller").length, 4);
  } finally {
    await h.close();
  }
});

test("customer calls back: asks about the quote, accepts, and books from offered times", async () => {
  let options: { start: string; say: string }[] = [];
  const h = await startHarness([
    // setup: tradie sends Sarah a quote
    [{ tool: "draft_quote", input: { customer_name: "Sarah Chen", customer_phone: "555 010 0201", address: "12 Smith Street", job_title: "Swap three downlights", labor_hours: 2, materials_cost: 90 } }],
    () => [{ tool: "send_quote", input: { quote_id: 6 } }],
    ["Sent."],
    // Sarah's call
    ["Materials is the three LED downlights and fittings, one hundred three fifty with tax on that part only."],
    // parallel tool calls in one round
    ["Great. ", { tool: "accept_quote", input: { quote_id: 6 } }, { tool: "find_times", input: { quote_id: 6 } }],
    (req: LLMRequest) => {
      options = (lastToolResult(req).options as typeof options) ?? [];
      return [`It's accepted. Dave can come ${options[0]!.say} or ${options[1]!.say}. Which suits?`];
    },
    () => [{ tool: "book_time", input: { quote_id: 6, start: options[1]!.start } }],
    (req: LLMRequest) => [`You're all set for ${lastToolResult(req).label}. You'll get a text to confirm.`],
  ]);
  try {
    const dave = await h.sim.call(TRADIE);
    await dave.ask("quote for Sarah Chen ...");
    dave.hangup();

    const call = await h.sim.call(SARAH);
    assert.equal(call.greeting, "Hi Sarah, thanks for calling Rossi Electric. This is Dave's AI assistant. Is this about the quote Dave sent you?");
    let reply = await call.ask("Yeah, what's the materials line for?");
    assert.match(reply, /three LED downlights/);
    const sys = h.llm.requests.at(-1)!.system;
    assert.match(sys, /Quote #6 - Swap three downlights at 12 Smith Street\. Status: sent\./);
    assert.match(sys, /Total: \$299\.97/);
    assert.deepEqual(h.llm.requests.at(-1)!.tools.sort(), ["accept_quote", "book_time", "decline_quote", "end_call", "find_times", "message_tradie", "transfer_to_tradie"]);

    reply = await call.ask("Okay, let's go ahead with it");
    assert.equal(reply, "Great. It's accepted. Dave can come today at 3 PM or tomorrow at 8 AM. Which suits?");
    assert.equal(h.store.getQuote(6)!.status, "accepted");
    assert.ok(h.sms.sent.some((m) => m.to === TRADIE && /Sarah Chen accepted the \$299\.97 quote/.test(m.body)));

    reply = await call.ask("tomorrow morning is good");
    assert.equal(reply, "You're all set for tomorrow at 8 AM. You'll get a text to confirm.");
    assert.equal(h.store.getQuote(6)!.status, "booked");
    const job = h.store.jobForQuote(6)!;
    assert.equal(job.start, "2027-01-13T13:00:00.000Z");
    assert.equal(job.end, "2027-01-13T15:00:00.000Z");
    assert.ok(h.sms.sent.some((m) => m.to === SARAH && /You're booked: Dave from Rossi Electric, Wed, Jan 13 at 8 AM \(about 2 hrs\) at 12 Smith Street/.test(m.body)));
    assert.ok(h.sms.sent.some((m) => m.to === TRADIE && /Booked: Sarah Chen - Swap three downlights - Wed, Jan 13 at 8 AM/.test(m.body)));
    call.hangup();
  } finally {
    await h.close();
  }
});

test("barge-in on a live call: tokens stop, history keeps only what was played, next reply answers the interruption", async () => {
  const h = await startHarness(
    [
      [{ tool: "daily_brief", input: {} }],
      (req: LLMRequest) => [String(lastToolResult(req).spoken) + " Want me to chase Mike?"],
      ["Not yet, Mike hasn't replied. Want me to nudge him now?"],
    ],
    { chunkDelayMs: 6, ttsCps: 250 },
  );
  try {
    const call = await h.sim.call(TRADIE);
    call.say("what's on today");
    await call.waitForPlayed(45);
    const live = h.app.calls[0]!;
    const { heard } = call.interrupt("hang on, did Mike call back?");
    const sentAtInterrupt = live.sent.length;
    const reply = await call.reply();
    // A token already on the wire when the caller cut in can still arrive (one
    // network round trip); after the server processes the interrupt, nothing
    // more of the old reply is sent.
    const NEW = "Not yet, Mike hasn't replied. Want me to nudge him now?";
    assert.ok(reply.text.endsWith(NEW), reply.text);
    const after = live.sent.slice(sentAtInterrupt).map((m) => String(m.token)).join("");
    const stray = after.slice(0, after.indexOf("Not yet")).trim();
    assert.ok(stray.split(/\s+/).filter(Boolean).length <= 1, `stray words after interrupt: "${stray}"`);
    assert.equal(h.llm.aborted, 1, "the model stream was cancelled");

    // What the model was told on the next turn:
    const msgs = h.llm.requests.at(-1)!.messages;
    const cutReply = textOf(msgs.at(-3)!);
    assert.ok(cutReply.endsWith("..."), cutReply);
    const kept = cutReply.slice(0, -3);
    assert.ok(heard.trim().startsWith(kept.trim().slice(0, 20)), `kept "${kept}" vs heard "${heard}"`);
    assert.ok(kept.length <= heard.length + 1, "never keeps more than was played");
    assert.ok(!cutReply.includes("Want me to chase Mike"), "unplayed text was dropped");
    assert.equal(textOf(msgs.at(-2)!), "hang on, did Mike call back?");
    assert.equal(msgs.at(-1)!.role, "system");
    call.hangup();
  } finally {
    await h.close();
  }
});

test("daily brief is complete and accurate, and chasing a quote texts the customer", async () => {
  let brief: Record<string, unknown> = {};
  const h = await startHarness([
    [{ tool: "daily_brief", input: {} }],
    (req: LLMRequest) => {
      brief = lastToolResult(req);
      return [String(brief.spoken)];
    },
    [{ tool: "chase_quote", input: { quote_id: 3 } }],
    ["Done, nudged Mike."],
  ]);
  try {
    const call = await h.sim.call(TRADIE);
    const reply = await call.ask("give me the rundown");
    assert.equal(
      reply,
      "Two jobs today. 9 AM, Priya Patel at 7 Elm Court, Install ceiling fan. 1 PM, Tom Rivera at 210 Pine Road, Replace two GFCI outlets. Two quotes waiting on an answer, worth three thousand five hundred ninety dollars and forty-seven cents all up. Mike Johnson's panel upgrade to 200 amp quote has been sitting 5 days. Grace Kim accepted but hasn't booked a time. Two new messages. Priya asked if you can also look at the porch light while you're there. New enquiry from Jake Morales at 33 Maple Drive: needs a circuit for a hot tub, call after 5.",
    );
    assert.deepEqual(brief.suggest_chasing, [{ quote_id: 3, customer: "Mike Johnson" }]);
    assert.equal(h.store.openInbox().length, 0, "messages marked as read once briefed");
    assert.equal(await call.ask("yeah chase Mike"), "Done, nudged Mike.");
    const nudge = h.sms.sent.find((m) => m.to === "+15550100102")!;
    assert.match(nudge.body, /^Hi Mike, Dave from Rossi Electric here, just checking in on the quote for panel upgrade to 200 amp \(\$/);
    assert.equal(h.store.getQuote(3)!.chaseCount, 1);
    call.hangup();
  } finally {
    await h.close();
  }
});

test("unknown caller: enquiry captured and texted to the tradie, then a live transfer that falls back to a message", async () => {
  const h = await startHarness([
    [{ tool: "take_enquiry", input: { name: "alex ward", address: "5 Spruce Way", job: "Outlet keeps tripping in the garage", best_time: "after 4" } }],
    ["Thanks Alex, I've passed that to Dave and he'll call you back this afternoon."],
    ["Okay, putting you through to Dave now.", { tool: "transfer_to_tradie", input: { reason: "Caller says outlet is sparking" } }],
  ]);
  try {
    const call = await h.sim.call("+15550100999");
    assert.equal(call.greeting, "Thanks for calling Rossi Electric. Dave's on a job right now; I'm Dave's AI assistant and I can take the details. What can we help you with?");
    await call.ask("Hi, I'm Alex at 5 Spruce Way, my garage outlet keeps tripping, call me after 4");
    assert.deepEqual(h.llm.requests[0]!.tools.sort(), ["end_call", "take_enquiry", "transfer_to_tradie"]);
    assert.ok(h.sms.sent.some((m) => m.to === TRADIE && /New enquiry: Alex Ward, 5 Spruce Way - Outlet keeps tripping in the garage\. Best time: after 4\. Call back: \+15550100999/.test(m.body)));
    assert.equal(await call.ask("actually it's sparking, can I talk to him?"), "Okay, putting you through to Dave now.");
    const end = await call.ended();
    const handoff = JSON.parse(String(end.handoffData));
    assert.equal(handoff.action, "transfer");

    // Twilio then calls the <Connect action> URL with the handoff data...
    const after = await h.sim.webhook("/voice/after", { CallSid: call.callSid, From: call.from, SessionStatus: "ended", HandoffData: String(end.handoffData) });
    assert.match(after.body, /<Dial callerId="\+15550109999" timeout="20" action="https:\/\/toolbelt\.example\.com\/voice\/dial-status\?from=%2B15550100999">\+15551230001<\/Dial>/);
    // ...and if Dave doesn't answer, the caller hears a fallback and Dave gets a text.
    const dial = await h.sim.webhook("/voice/dial-status?from=%2B15550100999", { CallSid: call.callSid, DialCallStatus: "no-answer" });
    assert.match(dial.body, /<Say language="en-US">Dave couldn&apos;t pick up right now/);
    assert.ok(h.sms.sent.some((m) => m.to === TRADIE && /Missed transfer from \+15550100999/.test(m.body)));
  } finally {
    await h.close();
  }
});

test("a customer's agent can't touch another customer's quote", async () => {
  const h = await startHarness([[{ tool: "accept_quote", input: { quote_id: 3 } }], ["Sorry, I can only help with your own quote."]]);
  try {
    const call = await h.sim.call("+15550100105"); // Linda; quote 3 is Mike's
    await call.ask("accept quote number 3");
    const res = h.llm.requests[1]!.messages.at(-1)!.content as { is_error?: boolean; content: string }[];
    assert.equal(res[0]!.is_error, true);
    assert.match(res[0]!.content, /isn't on this customer's account/);
    assert.equal(h.store.getQuote(3)!.status, "sent");
    call.hangup();
  } finally {
    await h.close();
  }
});

test("security: unsigned webhooks are refused and the websocket needs a token we issued", async () => {
  const h = await startHarness();
  try {
    const unsigned = await h.sim.webhook("/voice", { CallSid: "CA1", From: TRADIE }, { sign: false });
    assert.equal(unsigned.status, 403);
    const forged = await h.sim.webhook("/sms", { From: TRADIE, Body: "hi" }, { sign: false });
    assert.equal(forged.status, 403);

    const { default: WebSocket } = await import("ws");
    const ws = new WebSocket(h.sim.opts.baseUrl.replace("http", "ws") + "/relay");
    await new Promise((r) => ws.once("open", r));
    const got: string[] = [];
    ws.on("message", (d) => got.push(d.toString()));
    ws.send(JSON.stringify({ type: "setup", callSid: "CAfake", from: TRADIE, customParameters: { token: "guessed-token-value-123" } }));
    const code = await new Promise<number>((r) => ws.once("close", (c) => r(c)));
    assert.equal(code, 1008);
    assert.deepEqual(got.map((g) => JSON.parse(g).type), ["end"]);
    assert.equal(h.app.calls.length, 0);
  } finally {
    await h.close();
  }
});

test("optional tradie PIN: required on an unverified caller ID, skipped with STIR/SHAKEN A attestation", async () => {
  const h = await startHarness([["Morning Dave."]], { env: { TRADIE_PIN: "4321" } });
  try {
    const spoofable = await h.sim.call(TRADIE, { StirVerstat: "TN-Validation-Passed-C" });
    assert.equal(spoofable.greeting, "Hi, it's Toolbelt. What's your PIN?");
    assert.equal(await spoofable.ask("one two three four"), "That didn't match. What's your PIN?");
    assert.equal(h.llm.requests.length, 0, "nothing reaches the model before the PIN");
    assert.equal(await spoofable.ask("four three two one"), "Thanks. Two jobs today, two new messages. What do you need?");
    assert.equal(await spoofable.ask("morning"), "Morning Dave.");
    spoofable.hangup();

    const verified = await h.sim.call(TRADIE, { StirVerstat: "TN-Validation-Passed-A" });
    assert.match(verified.greeting, /^Hey Dave\./);
    verified.hangup();
  } finally {
    await h.close();
  }
});

test("silent caller: one check-in, then a polite hang-up", async () => {
  const h = await startHarness([], { env: { SILENCE_TIMEOUT_MS: "150" } });
  try {
    const call = await h.sim.call("+15550100999");
    assert.equal((await call.reply(2000)).text, "Are you still there?");
    assert.equal((await call.reply(2000)).text, "I'll let you go. Call back any time.");
    await call.ended(3000);
  } finally {
    await h.close();
  }
});

test("model outage mid-call: caller hears a recovery line, and the next turn works", async () => {
  const h = await startHarness([[{ error: "overloaded_error" }], ["Yes, still here. What do you need?"]]);
  try {
    const call = await h.sim.call(TRADIE);
    assert.equal(await call.ask("hey"), "Sorry, I lost my train of thought there. Can you say that again?");
    assert.equal(await call.ask("you there?"), "Yes, still here. What do you need?");
    assert.ok(h.logs.some((l) => l.event === "llm.error"));
    call.hangup();
  } finally {
    await h.close();
  }
});
