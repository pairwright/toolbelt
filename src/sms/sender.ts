// Outbound SMS. In production this is the Twilio Messages API; offline (no
// credentials, tests, simulator) messages are written to the sms_log table
// with status "simulated" so the whole flow is still observable.

import twilio from "twilio";
import type { Store } from "../db/store.ts";

export interface SmsResult {
  ok: boolean;
  status: string;
  sid: string | null;
  error?: string;
}

export interface SmsSender {
  send(to: string, body: string): Promise<SmsResult>;
}

export class LoggingSmsSender implements SmsSender {
  readonly sent: { to: string; body: string }[] = [];
  private readonly store: Store;
  private readonly from: string;
  constructor(store: Store, from: string) {
    this.store = store;
    this.from = from;
  }
  async send(to: string, body: string): Promise<SmsResult> {
    this.sent.push({ to, body });
    this.store.logSms({ direction: "out", toPhone: to, fromPhone: this.from, body, status: "simulated", providerSid: null, error: null });
    return { ok: true, status: "simulated", sid: null };
  }
}

export class TwilioSmsSender implements SmsSender {
  private readonly client: ReturnType<typeof twilio>;
  private readonly store: Store;
  private readonly from: string;
  private readonly statusCallback: string | undefined;
  constructor(opts: { accountSid: string; authToken: string; from: string; store: Store; statusCallback?: string }) {
    this.client = twilio(opts.accountSid, opts.authToken);
    this.store = opts.store;
    this.from = opts.from;
    this.statusCallback = opts.statusCallback;
  }
  async send(to: string, body: string): Promise<SmsResult> {
    try {
      const msg = await this.client.messages.create({
        to,
        from: this.from,
        body,
        ...(this.statusCallback ? { statusCallback: this.statusCallback } : {}),
      });
      this.store.logSms({ direction: "out", toPhone: to, fromPhone: this.from, body, status: msg.status, providerSid: msg.sid, error: null });
      return { ok: true, status: msg.status, sid: msg.sid };
    } catch (err) {
      const e = err as { message?: string; code?: number };
      const error = `${e.code ?? ""} ${e.message ?? String(err)}`.trim();
      this.store.logSms({ direction: "out", toPhone: to, fromPhone: this.from, body, status: "failed", providerSid: null, error });
      return { ok: false, status: "failed", sid: null, error };
    }
  }
}
