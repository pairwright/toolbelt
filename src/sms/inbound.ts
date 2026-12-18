// Inbound SMS: the same number customers call can be texted. Simple replies
// ("YES", "1") are handled deterministically so the promise printed on every
// quote ("Reply YES to accept") works even if the model is unavailable;
// everything else goes to the same agent as the phone line, in text mode.

import type Anthropic from "@anthropic-ai/sdk";
import type { BackOffice } from "../domain/backoffice.ts";
import type { LLM } from "../llm/types.ts";
import { Conversation, type SpeechSink } from "../agent/conversation.ts";
import { buildSystem, buildTools, type CallContext } from "../agent/roles.ts";
import { identifyCaller } from "../agent/identify.ts";
import type { Slot } from "../domain/schedule.ts";

const THREAD_TTL_MS = 48 * 3600_000;
const OPT_KEYWORDS = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|start|unstop|help|info)\s*$/i;
const YES = /^\s*(yes|yep|yeah|yup|y|accept|accepted|ok|okay|sure|go ahead|sounds good)(,?\s*(please|thanks|thank you|let's do it|go ahead))?[\s.!]*$/i;

interface ThreadState {
  offered?: { quoteId: number; slots: Slot[] };
}

export async function handleInboundSms(
  p: { from: string; to: string; body: string },
  deps: { bo: BackOffice; llm: LLM; log: (e: string, d?: Record<string, unknown>) => void },
): Promise<string | null> {
  const { bo, llm, log } = deps;
  const body = p.body.trim();
  bo.store.logSms({ direction: "in", toPhone: p.to, fromPhone: p.from, body, status: "received", providerSid: null, error: null });
  if (!body || OPT_KEYWORDS.test(body)) return null; // Twilio's opt-out handling owns these keywords

  const ctx: CallContext = { ...identifyCaller(p.from, bo), channel: "sms" };
  const thread = bo.store.getThread(p.from);
  const fresh = thread && bo.now().getTime() - Date.parse(thread.updatedAt) < THREAD_TTL_MS;
  const state: ThreadState = (fresh ? (thread!.state as ThreadState) : {}) ?? {};
  const history = (fresh ? (thread!.history as Anthropic.MessageParam[]) : []) ?? [];

  // ---- deterministic fast paths for customers
  if (ctx.role === "customer" && ctx.customer) {
    const c = ctx.customer;
    const pick = body.match(/^\s*([12])\s*[.!]?\s*$/);
    if (pick && state.offered) {
      const slot = state.offered.slots[Number(pick[1]) - 1];
      if (slot) {
        const r = await bo.book(state.offered.quoteId, slot.start);
        const reply = r.ok
          ? `Done - you're booked for ${bo.writtenWhen(slot.start)}. ${bo.b.tradieName} will see you then.`
          : `Sorry, that time just went. Reply with a day that suits and I'll find another.`;
        bo.store.saveThread(p.from, appendExchange(history, body, reply), r.ok ? {} : (state as Record<string, unknown>));
        return reply;
      }
    }
    if (YES.test(body)) {
      const sent = bo.store.quotesForCustomer(c.id).filter((q) => q.status === "sent");
      if (sent.length === 1) {
        const q = sent[0]!;
        const r = await bo.acceptQuote(q.id, "sms");
        if (r.ok) {
          const slots = bo.offerSlots(q.id);
          const first = c.name.split(" ")[0];
          const reply = slots.length
            ? `Thanks ${first}! Quote accepted. ${bo.b.tradieName} can come ${slots.map((s, i) => `${i + 1}) ${bo.writtenWhen(s.start)}`).join(" or ")}. Reply 1${slots.length > 1 ? " or 2" : ""}, or tell me a day that suits.`
            : `Thanks ${first}! Quote accepted. ${bo.b.tradieName} will be in touch to book a time.`;
          bo.store.saveThread(p.from, appendExchange(history, body, reply), slots.length ? { offered: { quoteId: q.id, slots } } : {});
          return reply;
        }
      }
    }
  }

  // ---- everything else: the agent, in text mode
  const conv = new Conversation({
    llm,
    system: buildSystem(ctx, bo),
    tools: buildTools(ctx, bo),
    fallbackLine: "",
    log: (e, d) => log(e, { sms: p.from, ...d }),
  });
  conv.history.push(...history);
  let text = "";
  const sink: SpeechSink = {
    write: (raw) => {
      text += raw;
      return raw;
    },
    flush: () => "",
    end: () => {},
  };
  const handle = await conv.startTurn(body, sink);
  const outcome = await handle.done;
  if (outcome.status === "error" || outcome.status === "refusal" || !text.trim()) {
    log("sms.fallback", { status: outcome.status });
    await bo.messageTradie(ctx.customer, p.from, body, false);
    return `Thanks - I've passed your message to ${bo.b.tradieName}, who'll get back to you soon.`;
  }
  bo.store.saveThread(p.from, trimHistory(conv.history), {});
  return text.trim();
}

function appendExchange(history: Anthropic.MessageParam[], userText: string, reply: string): Anthropic.MessageParam[] {
  const h = [...history];
  const last = h.at(-1);
  if (last && last.role === "user") h.pop();
  h.push({ role: "user", content: userText }, { role: "assistant", content: reply });
  return trimHistory(h);
}

/** Keep the last ~20 messages, starting at a plain user message. */
function trimHistory(h: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  let out = h.filter((m) => m.role !== "system").slice(-20);
  while (out.length && !(out[0]!.role === "user" && (typeof out[0]!.content === "string" || !out[0]!.content.some((b) => b.type === "tool_result")))) {
    out = out.slice(1);
  }
  return out;
}
