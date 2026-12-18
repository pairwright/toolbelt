// The same number by text, plus the quote web page and admin view.

import { test } from "node:test";
import assert from "node:assert/strict";
import { startHarness, TRADIE, textOf } from "./helpers.ts";

const LINDA = "+15550100105"; // seeded: EV charger quote #4, sent yesterday
const MIKE = "+15550100102"; // seeded: panel upgrade quote #3, sent 5 days ago

test("customer texts YES: accepted without the model, offered two times, replies 2 to book", async () => {
  const h = await startHarness([]);
  try {
    const r1 = await h.sim.sms(LINDA, "Yes!");
    assert.equal(r1, "Thanks Linda! Quote accepted. Dave can come 1) Wed, Jan 13 at 8 AM or 2) Thu, Jan 14 at 8 AM. Reply 1 or 2, or tell me a day that suits.");
    assert.equal(h.llm.requests.length, 0, "deterministic path, no model call");
    assert.equal(h.store.getQuote(4)!.status, "accepted");
    assert.ok(h.sms.sent.some((m) => m.to === TRADIE && /Linda Brooks accepted the \$1,174\.22 quote \(EV charger install\) by sms/.test(m.body)));

    const r2 = await h.sim.sms(LINDA, "2");
    assert.equal(r2, "Done - you're booked for Thu, Jan 14 at 8 AM. Dave will see you then.");
    assert.equal(h.store.getQuote(4)!.status, "booked");
    assert.equal(h.store.jobForQuote(4)!.start, "2027-01-14T13:00:00.000Z");
  } finally {
    await h.close();
  }
});

test("free-text SMS goes to the agent with the thread's history; price requests are relayed, not granted", async () => {
  const h = await startHarness([
    [{ tool: "message_tradie", input: { message: "Mike asks if the panel upgrade can be done for $2,000." } }],
    ["I can't change the price myself, but I've passed that to Dave and he'll get back to you today."],
    ["You're welcome, Mike!"],
  ]);
  try {
    const r1 = await h.sim.sms(MIKE, "Any chance you could do it for 2000?");
    assert.equal(r1, "I can't change the price myself, but I've passed that to Dave and he'll get back to you today.");
    assert.ok(h.store.openInbox().some((i) => /Mike asks if the panel upgrade can be done for \$2,000/.test(i.text)));
    assert.ok(h.sms.sent.some((m) => m.to === TRADIE && /Message from Mike Johnson/.test(m.body)));
    assert.match(h.llm.requests[0]!.system, /replying by text message/);
    assert.ok(!h.llm.requests[0]!.tools.includes("end_call"));

    const r2 = await h.sim.sms(MIKE, "thanks");
    assert.equal(r2, "You're welcome, Mike!");
    const msgs = h.llm.requests[2]!.messages;
    assert.equal(textOf(msgs[0]!), "Any chance you could do it for 2000?");
    assert.equal(textOf(msgs.at(-1)!), "thanks");
  } finally {
    await h.close();
  }
});

test("opt-out keywords are left to Twilio; model failure falls back to a human-readable reply", async () => {
  const h = await startHarness([[{ error: "rate_limit_error" }]]);
  try {
    assert.equal(await h.sim.sms(MIKE, "STOP"), null);
    const r = await h.sim.sms(MIKE, "what time are you coming?");
    assert.equal(r, "Thanks - I've passed your message to Dave, who'll get back to you soon.");
    assert.ok(h.sms.sent.some((m) => m.to === TRADIE && /what time are you coming\?/.test(m.body)));
  } finally {
    await h.close();
  }
});

test("quote page shows the itemised quote and can accept it; admin page is token-protected", async () => {
  const h = await startHarness();
  try {
    const q = h.store.getQuote(3)!;
    const base = h.sim.opts.baseUrl;
    const page = await (await fetch(`${base}/q/${q.token}`)).text();
    assert.match(page, /Panel upgrade to 200 amp/);
    assert.match(page, /\$2,416\.25/);
    assert.match(page, /Accept quote/);
    const accepted = await (await fetch(`${base}/q/${q.token}/accept`, { method: "POST" })).text();
    assert.match(accepted, /Quote accepted/);
    assert.equal(h.store.getQuote(3)!.status, "accepted");
    assert.equal((await fetch(`${base}/q/not-a-real-token`)).status, 404);
    assert.equal((await fetch(`${base}/admin`)).status, 401);
    const admin = await (await fetch(`${base}/admin?token=admintoken`)).text();
    assert.match(admin, /Back office/);
    assert.match(admin, /Mike Johnson/);
    // Twilio's delivery callback updates the logged text (e.g. unregistered 10DLC -> 30034).
    const out = h.store.logSms({ direction: "out", toPhone: MIKE, fromPhone: "+15550109999", body: "x", status: "sent", providerSid: "SM123", error: null });
    assert.equal((await h.sim.webhook("/sms/status", { MessageSid: "SM123", MessageStatus: "undelivered", ErrorCode: "30034" })).status, 204);
    const row = h.store.smsLog(100).find((m) => m.id === out.id)!;
    assert.equal(row.status, "undelivered");
    assert.equal(row.error, "Twilio error 30034");
    const health = (await (await fetch(`${base}/healthz`)).json()) as { ok: boolean };
    assert.equal(health.ok, true);
  } finally {
    await h.close();
  }
});
