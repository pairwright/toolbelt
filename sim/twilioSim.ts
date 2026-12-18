// A local stand-in for Twilio, speaking the same protocols the real thing does:
//  - signed form-encoded webhooks (X-Twilio-Signature) for /voice and /sms
//  - the ConversationRelay websocket: setup / prompt / interrupt / dtmf in,
//    text tokens / end out
// It also models TTS playback (text "plays" at a fixed characters-per-second
// rate), so barge-in can be tested the way it happens on a real call: the
// interrupt carries the text that had actually been played.

import twilio from "twilio";
import WebSocket from "ws";
import { randomBytes } from "node:crypto";

export interface SimOptions {
  baseUrl: string; // where the app is listening, e.g. http://127.0.0.1:8080
  publicUrl: string; // the app's configured PUBLIC_URL (what Twilio would sign)
  authToken: string;
  twilioNumber: string;
  ttsCharsPerSecond?: number;
}

function sid(prefix: string): string {
  return prefix + randomBytes(16).toString("hex");
}

function attr(xml: string, tag: string, name: string): string | null {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*\\b${name}="([^"]*)"`));
  return m ? decode(m[1]!) : null;
}
function decode(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export class TwilioSim {
  readonly opts: SimOptions;
  constructor(opts: SimOptions) {
    this.opts = opts;
  }

  async webhook(path: string, params: Record<string, string>, opts: { sign?: boolean } = {}): Promise<{ status: number; body: string }> {
    const url = this.opts.publicUrl + path;
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (opts.sign !== false) headers["x-twilio-signature"] = twilio.getExpectedTwilioSignature(this.opts.authToken, url, params);
    const res = await fetch(this.opts.baseUrl + path, { method: "POST", headers, body: new URLSearchParams(params).toString() });
    return { status: res.status, body: await res.text() };
  }

  /** Text the app's number. Returns the TwiML <Message> reply body, or null. */
  async sms(from: string, body: string): Promise<string | null> {
    const r = await this.webhook("/sms", { MessageSid: sid("SM"), AccountSid: sid("AC"), From: from, To: this.opts.twilioNumber, Body: body, NumMedia: "0" });
    if (r.status !== 200) throw new Error(`sms webhook ${r.status}: ${r.body}`);
    const m = r.body.match(/<Message>([\s\S]*?)<\/Message>/);
    return m ? decode(m[1]!) : null;
  }

  /** Dial the app's number from `from`. */
  async call(from: string, extra: Record<string, string> = {}): Promise<SimCall> {
    const callSid = sid("CA");
    const r = await this.webhook("/voice", { CallSid: callSid, AccountSid: sid("AC"), From: from, To: this.opts.twilioNumber, Direction: "inbound", CallStatus: "ringing", ...extra });
    if (r.status !== 200) throw new Error(`voice webhook ${r.status}: ${r.body}`);
    const twiml = r.body;
    const wsUrl = attr(twiml, "ConversationRelay", "url");
    if (!wsUrl) throw new Error(`no <ConversationRelay url> in TwiML: ${twiml}`);
    const params: Record<string, string> = {};
    for (const m of twiml.matchAll(/<Parameter\b[^>]*name="([^"]*)"[^>]*value="([^"]*)"/g)) params[decode(m[1]!)] = decode(m[2]!);
    const greeting = attr(twiml, "ConversationRelay", "welcomeGreeting") ?? "";
    const local = this.opts.baseUrl.replace(/^http/, "ws") + new URL(wsUrl).pathname;
    const ws = new WebSocket(local, { headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(this.opts.authToken, wsUrl, {}) } });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const call = new SimCall(ws, { callSid, from, greeting, twiml, cps: this.opts.ttsCharsPerSecond ?? 60 });
    const sessionId = sid("VX");
    call.sessionId = sessionId;
    ws.send(
      JSON.stringify({
        type: "setup",
        sessionId,
        accountSid: sid("AC"),
        parentCallSid: "",
        callSid,
        from,
        to: this.opts.twilioNumber,
        forwardedFrom: "",
        callType: "PSTN",
        callerName: "",
        direction: "inbound",
        callStatus: "RINGING",
        customParameters: params,
      }),
    );
    return call;
  }
}

export interface Reply {
  text: string;
  tokens: string[];
}

export class SimCall {
  readonly ws: WebSocket;
  readonly callSid: string;
  readonly from: string;
  readonly greeting: string;
  readonly twiml: string;
  sessionId = "";
  readonly received: Record<string, unknown>[] = [];
  private readonly cps: number;
  private current: { text: string; tokens: string[]; startedAt: number } | null = null;
  /** Audio "playing" right now: keeps playing after the last token arrives. */
  private playing: { text: string; startedAt: number } | null = null;
  private readonly completed: Reply[] = [];
  private waiters: ((r: Reply) => void)[] = [];
  private endWaiters: ((d: Record<string, unknown>) => void)[] = [];
  endMessage: Record<string, unknown> | null = null;
  closed = false;
  /** Called for each text token as it arrives (for the interactive CLI). */
  onToken: ((token: string, last: boolean) => void) | null = null;

  constructor(ws: WebSocket, o: { callSid: string; from: string; greeting: string; twiml: string; cps: number }) {
    this.ws = ws;
    this.callSid = o.callSid;
    this.from = o.from;
    this.greeting = o.greeting;
    this.twiml = o.twiml;
    this.cps = o.cps;
    ws.on("message", (data) => this.onMessage(JSON.parse(data.toString())));
    ws.on("close", () => {
      this.closed = true;
    });
  }

  private onMessage(msg: Record<string, unknown>): void {
    this.received.push(msg);
    if (msg.type === "text") {
      const token = String(msg.token ?? "");
      if (!this.current) {
        this.current = { text: "", tokens: [], startedAt: Date.now() };
        this.playing = { text: "", startedAt: Date.now() };
      }
      this.current.text += token;
      if (this.playing) this.playing.text += token;
      if (token) this.current.tokens.push(token);
      this.onToken?.(token, Boolean(msg.last));
      if (msg.last) {
        const r: Reply = { text: this.current.text.trim(), tokens: this.current.tokens };
        this.current = null;
        const w = this.waiters.shift();
        if (w) w(r);
        else this.completed.push(r);
      }
    } else if (msg.type === "end") {
      this.endMessage = msg;
      for (const w of this.endWaiters.splice(0)) w(msg);
    }
  }

  send(obj: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(obj));
  }

  /** Caller finishes speaking an utterance. */
  say(text: string): void {
    this.send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
  }

  press(digits: string): void {
    for (const d of digits) this.send({ type: "dtmf", digit: d });
  }

  /** Wait for the next complete reply (`last: true`). */
  reply(timeoutMs = 5000): Promise<Reply> {
    const ready = this.completed.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no reply within ${timeoutMs}ms (partial: "${this.current?.text ?? ""}")`)), timeoutMs);
      this.waiters.push((r) => {
        clearTimeout(t);
        resolve(r);
      });
    });
  }

  /** Say something and wait for the answer. */
  async ask(text: string, timeoutMs?: number): Promise<string> {
    this.say(text);
    return (await this.reply(timeoutMs)).text;
  }

  /** Text of the reply currently being received (not yet complete). */
  get inProgress(): string {
    return this.current?.text ?? "";
  }

  /** How much of the current reply would have been played by now. */
  played(): { text: string; ms: number } {
    if (!this.playing) return { text: "", ms: 0 };
    const ms = Date.now() - this.playing.startedAt;
    const chars = Math.min(this.playing.text.length, Math.floor((ms / 1000) * this.cps));
    return { text: this.playing.text.slice(0, chars), ms };
  }

  /** Is the agent still talking (tokens streaming, or audio still playing out)? */
  isSpeaking(): boolean {
    return Boolean(this.current) || (this.playing !== null && this.played().text.length < this.playing.text.length);
  }

  /** Wait until at least `chars` characters of the current reply have played. */
  async waitForPlayed(chars: number, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (this.played().text.length < chars) {
      if (Date.now() - start > timeoutMs) throw new Error(`only played "${this.played().text}"`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /**
   * Barge in: like ConversationRelay, report what had been played, discard
   * the rest of the reply, then (optionally) deliver what the caller said.
   */
  interrupt(thenSay?: string): { heard: string } {
    const p = this.played();
    this.send({ type: "interrupt", utteranceUntilInterrupt: p.text, durationUntilInterruptMs: p.ms });
    this.current = null;
    this.playing = null;
    this.completed.length = 0; // whatever was queued to play is cut off too
    if (thenSay) this.say(thenSay);
    return { heard: p.text };
  }

  ended(timeoutMs = 8000): Promise<Record<string, unknown>> {
    if (this.endMessage) return Promise.resolve(this.endMessage);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("call did not end")), timeoutMs);
      this.endWaiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  }

  hangup(): void {
    this.ws.close(1000);
  }
}
