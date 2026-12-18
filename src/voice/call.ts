// One live phone call over Twilio ConversationRelay.
//
// The /voice webhook (signature-checked) decides who is calling and issues a
// one-time token, which Twilio hands back to us in the websocket `setup`
// message via <Parameter>. Only a setup carrying a token we issued for that
// CallSid gets an agent, so nobody can open the websocket directly and claim
// to be the tradie.

import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import type { Config } from "../config.ts";
import type { BackOffice } from "../domain/backoffice.ts";
import type { LLM } from "../llm/types.ts";
import { Conversation, type SpeechSink, type TurnOutcome } from "../agent/conversation.ts";
import { buildSystem, buildTools, type CallContext } from "../agent/roles.ts";
import { SpeechNormalizer } from "./speech.ts";

export interface PendingCall {
  token: string;
  callSid: string;
  ctx: CallContext;
  pinRequired: boolean;
  createdAt: number;
}

type Logger = (event: string, data?: Record<string, unknown>) => void;

export class CallRegistry {
  private readonly pending = new Map<string, PendingCall>();
  private readonly live = new Map<string, LiveCall>(); // by token
  private readonly ttlMs: number;
  constructor(ttlMs = 10 * 60_000) {
    this.ttlMs = ttlMs;
  }
  issue(p: Omit<PendingCall, "token" | "createdAt">): PendingCall {
    this.gc();
    const call: PendingCall = { ...p, token: randomBytes(18).toString("base64url"), createdAt: Date.now() };
    this.pending.set(call.token, call);
    return call;
  }
  claim(token: string | undefined, callSid: string | undefined): PendingCall | null {
    if (!token) return null;
    const p = this.pending.get(token);
    if (!p || (callSid && p.callSid !== callSid)) return null;
    return p;
  }
  liveByToken(token: string): LiveCall | undefined {
    return this.live.get(token);
  }
  setLive(token: string, call: LiveCall): void {
    this.live.set(token, call);
  }
  finish(token: string): void {
    this.live.delete(token);
    this.pending.delete(token);
  }
  get liveCount(): number {
    return this.live.size;
  }
  private gc(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [k, v] of this.pending) if (v.createdAt < cutoff && !this.live.has(k)) this.pending.delete(k);
  }
}

export interface CallDeps {
  config: Config;
  bo: BackOffice;
  llm: LLM;
  registry: CallRegistry;
  log: Logger;
  /** Speaking-rate estimate used to time silence prompts and hang-ups. */
  charsPerSecond?: number;
}

type Inbound =
  | { type: "setup"; callSid?: string; sessionId?: string; from?: string; customParameters?: Record<string, string>; connectionType?: string }
  | { type: "prompt"; voicePrompt: string; last?: boolean; lang?: string }
  | { type: "interrupt"; utteranceUntilInterrupt?: string; durationUntilInterruptMs?: number }
  | { type: "dtmf"; digit: string }
  | { type: "error"; description?: string }
  | { type: "info"; name?: string; value?: unknown };

const WORD_DIGITS: Record<string, string> = {
  zero: "0", oh: "0", o: "0", one: "1", two: "2", to: "2", too: "2", three: "3", four: "4", for: "4", five: "5",
  six: "6", seven: "7", eight: "8", ate: "8", nine: "9",
};
export function digitsFromSpeech(s: string): string {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((w) => (/^\d+$/.test(w) ? w : WORD_DIGITS[w] ?? ""))
    .join("");
}

/** Handles the websocket for one call (survives a reconnect via `attach`). */
export class LiveCall {
  readonly pending: PendingCall;
  readonly conversation: Conversation;
  private readonly deps: CallDeps;
  private ws: WebSocket | null = null;
  private queue: Promise<void> = Promise.resolve();
  private silenceTimer: NodeJS.Timeout | null = null;
  private silenceCount = 0;
  private endTimer: NodeJS.Timeout | null = null;
  private dtmfBuffer = "";
  private dtmfTimer: NodeJS.Timeout | null = null;
  private pinOk: boolean;
  private pinTries = 0;
  private ended = false;
  private closed = false;
  private callLogId: number | null = null;
  private readonly firstTextMs: number[] = [];
  private turns = 0;
  readonly transcript: { who: string; text: string; at: string }[] = [];
  /** Everything we sent as text tokens (for tests / debugging). */
  readonly sent: Record<string, unknown>[] = [];

  constructor(pending: PendingCall, deps: CallDeps) {
    this.pending = pending;
    this.deps = deps;
    this.pinOk = !pending.pinRequired;
    const ctx = pending.ctx;
    const b = deps.config.business;
    this.conversation = new Conversation({
      llm: deps.llm,
      system: buildSystem(ctx, deps.bo),
      tools: buildTools(ctx, deps.bo, { canTransfer: () => this.canTransfer() }),
      fallbackLine:
        ctx.role === "tradie"
          ? "Sorry, I lost my train of thought there. Can you say that again?"
          : `Sorry, I'm having a bit of trouble on my end. Could you say that again? If it keeps happening I'll get ${b.tradieName} to call you back.`,
      log: (e, d) => deps.log(e, { callSid: pending.callSid, ...d }),
    });
  }

  private get cps(): number {
    return this.deps.charsPerSecond ?? 14;
  }

  attachCount = 0;
  attach(ws: WebSocket): void {
    this.ws = ws;
    this.attachCount++;
  }

  /** Feed one websocket message. Messages are processed strictly in order. */
  onMessage(raw: string): Promise<void> {
    this.queue = this.queue.then(() => this.process(raw)).catch((err) => this.deps.log("call.error", { error: String(err?.stack ?? err) }));
    return this.queue;
  }

  private async process(raw: string): Promise<void> {
    let msg: Inbound;
    try {
      msg = JSON.parse(raw) as Inbound;
    } catch {
      this.deps.log("relay.bad_json", { raw: raw.slice(0, 200) });
      return;
    }
    switch (msg.type) {
      case "setup":
        return this.onSetup(msg);
      case "prompt":
        return this.onPrompt(msg);
      case "interrupt":
        return this.onInterrupt(msg);
      case "dtmf":
        return this.onDtmf(msg.digit);
      case "error":
        this.deps.log("relay.error", { callSid: this.pending.callSid, description: msg.description });
        return;
      default:
        this.deps.log("relay.message", { callSid: this.pending.callSid, msg });
    }
  }

  private onSetup(msg: Extract<Inbound, { type: "setup" }>): void {
    if (msg.connectionType === "reconnect") {
      this.deps.log("call.reconnected", { callSid: this.pending.callSid, sessionId: msg.sessionId });
      return;
    }
    this.callLogId = this.deps.bo.store.startCall({
      callSid: this.pending.callSid,
      sessionId: msg.sessionId ?? null,
      fromPhone: this.pending.ctx.callerPhone,
      role: this.pending.ctx.role,
    });
    if (this.pending.ctx.greeting) this.transcript.push({ who: "agent", text: this.pending.ctx.greeting, at: new Date().toISOString() });
    this.deps.log("call.started", { callSid: this.pending.callSid, role: this.pending.ctx.role });
    this.armSilence(this.pending.ctx.greeting?.length ?? 0);
  }

  private async onPrompt(msg: Extract<Inbound, { type: "prompt" }>): Promise<void> {
    if (msg.last === false) return; // partial transcript (only if partialPrompts is on)
    const text = (msg.voicePrompt ?? "").trim();
    if (!text || this.ended) return;
    this.clearSilence();
    this.silenceCount = 0;
    this.transcript.push({ who: "caller", text, at: new Date().toISOString() });

    if (!this.pinOk) return this.checkPin(digitsFromSpeech(text));
    await this.runTurn(text);
  }

  private async onInterrupt(msg: Extract<Inbound, { type: "interrupt" }>): Promise<void> {
    this.clearSilence();
    if (this.endTimer && !this.ended) {
      // They talked over our goodbye/transfer line: keep the call going.
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    const r = await this.conversation.interrupt(msg.utteranceUntilInterrupt ?? "", msg.durationUntilInterruptMs);
    if (r) {
      const last = [...this.transcript].reverse().find((t) => t.who === "agent");
      if (last) last.text = `${r.heard.trim()} [interrupted]`;
    }
  }

  private onDtmf(digit: string): void {
    this.clearSilence();
    this.dtmfBuffer += digit;
    if (this.dtmfTimer) clearTimeout(this.dtmfTimer);
    if (!this.pinOk && this.dtmfBuffer.length >= this.deps.config.tradiePin.length) {
      const d = this.dtmfBuffer;
      this.dtmfBuffer = "";
      this.checkPin(d);
      return;
    }
    // Wait for the caller to finish keying (e.g. "1" to confirm, or a number).
    this.dtmfTimer = setTimeout(() => {
      const d = this.dtmfBuffer;
      this.dtmfBuffer = "";
      if (d && this.pinOk) void this.onMessage(JSON.stringify({ type: "prompt", voicePrompt: `(keypad: ${d})`, last: true }));
    }, 1200);
  }

  private checkPin(digits: string): void {
    const pin = this.deps.config.tradiePin;
    if (digits.includes(pin) && pin) {
      this.pinOk = true;
      this.speak(`Thanks. ${this.deps.bo.greetingTeaser()} What do you need?`);
      return;
    }
    this.pinTries++;
    if (this.pinTries >= 3) {
      this.speak("Sorry, I couldn't verify that. Goodbye.");
      this.scheduleEnd("Sorry, I couldn't verify that. Goodbye.".length, undefined);
      return;
    }
    this.speak("That didn't match. What's your PIN?");
  }

  private canTransfer(): boolean {
    const b = this.deps.config.business;
    if (!b.tradiePhone || this.pending.ctx.callerPhone.replace(/\D/g, "") === b.tradiePhone.replace(/\D/g, "")) return false;
    return true;
  }

  // ---------------------------------------------------------------- output

  private send(obj: Record<string, unknown>): void {
    this.sent.push(obj);
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  /** Speak a fixed line (not from the model) as one complete reply. */
  private speak(text: string): void {
    this.send({ type: "text", token: text, last: true });
    this.transcript.push({ who: "agent", text, at: new Date().toISOString() });
  }

  private makeSink(): SpeechSink {
    const norm = new SpeechNormalizer(this.deps.bo.money);
    return {
      write: (raw) => {
        const out = norm.push(raw);
        if (out) this.send({ type: "text", token: out, last: false });
        return out;
      },
      flush: () => {
        const out = norm.flush();
        if (out) this.send({ type: "text", token: out, last: false });
        return out;
      },
      end: () => this.send({ type: "text", token: "", last: true }),
    };
  }

  private async runTurn(text: string): Promise<void> {
    const started = Date.now();
    const handle = await this.conversation.startTurn(text, this.makeSink());
    // Don't block the message queue on the reply: an `interrupt` must be able
    // to arrive and abort it.
    void handle.done.then((outcome) => this.afterTurn(outcome, started));
  }

  private afterTurn(o: TurnOutcome, started: number): void {
    this.turns++;
    if (o.firstTextMs !== null) this.firstTextMs.push(o.firstTextMs);
    this.deps.log("turn.done", {
      callSid: this.pending.callSid,
      status: o.status,
      firstTextMs: o.firstTextMs,
      totalMs: Date.now() - started,
      tools: o.toolCalls.map((t) => t.name),
    });
    if (o.status === "aborted") return;
    if (o.spoken.trim()) this.transcript.push({ who: "agent", text: o.spoken.trim(), at: new Date().toISOString() });
    if (o.endCall) {
      this.scheduleEnd(o.spoken.length, o.endCall.handoff);
      return;
    }
    if (!this.conversation.busy) this.armSilence(o.spoken.length);
  }

  /** End the call once the last words have (probably) finished playing. */
  private scheduleEnd(spokenChars: number, handoff?: Record<string, unknown>): void {
    this.clearSilence();
    if (this.endTimer) clearTimeout(this.endTimer);
    const ms = Math.round((spokenChars / this.cps) * 1000) + 1200;
    this.endTimer = setTimeout(() => {
      this.ended = true;
      this.send(handoff ? { type: "end", handoffData: JSON.stringify(handoff) } : { type: "end" });
      this.deps.log("call.end_sent", { callSid: this.pending.callSid, handoff });
    }, ms);
  }

  // Twilio only sends `prompt` when someone speaks; a silent caller (dropped
  // audio, put the phone down) needs us to notice. See CR best practices.
  private armSilence(spokenChars: number): void {
    this.clearSilence();
    if (this.ended) return;
    const ms = Math.round((spokenChars / this.cps) * 1000) + this.deps.config.silenceMs;
    this.silenceTimer = setTimeout(() => {
      this.silenceCount++;
      if (this.silenceCount === 1) {
        const line = "Are you still there?";
        this.speak(line);
        this.conversation.addNote(`The caller went quiet, so you asked "${line}"`);
        this.armSilence(line.length);
      } else {
        const line = "I'll let you go. Call back any time.";
        this.speak(line);
        this.scheduleEnd(line.length);
      }
    }, ms);
  }

  private clearSilence(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  /** Websocket closed for good (or call over): stop timers, write the call log. */
  close(status: string): void {
    if (this.closed) return;
    this.closed = true;
    this.conversation.abort();
    this.clearSilence();
    if (this.endTimer) clearTimeout(this.endTimer);
    if (this.dtmfTimer) clearTimeout(this.dtmfTimer);
    this.ended = true;
    const avg = this.firstTextMs.length ? this.firstTextMs.reduce((a, b) => a + b, 0) / this.firstTextMs.length : null;
    if (this.callLogId !== null) {
      this.deps.bo.store.finishCall(this.callLogId, { status, turns: this.turns, firstTokenMsAvg: avg, transcript: this.transcript });
    }
    this.deps.log("call.closed", { callSid: this.pending.callSid, status, turns: this.turns, avgFirstTextMs: avg });
  }
}
