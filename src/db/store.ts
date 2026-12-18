// SQLite persistence using Node's built-in node:sqlite (no native addon to
// compile, so the Docker image and free-tier hosts stay simple).

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import type { TaxBase } from "../config.ts";
import type { ExtraItem } from "../domain/pricing.ts";

export type QuoteStatus = "draft" | "sent" | "accepted" | "declined" | "booked" | "cancelled";

export interface Customer {
  id: number;
  name: string;
  phone: string | null;
  address: string | null;
  notes: string | null;
  createdAt: string;
}

export interface Quote {
  id: number;
  token: string;
  customerId: number;
  jobTitle: string;
  scopeNotes: string;
  labourHours: number;
  labourRateCents: number;
  materialsCostCents: number;
  markupPct: number;
  extras: ExtraItem[];
  calloutCents: number;
  taxRatePct: number;
  taxLabel: string;
  taxBase: TaxBase;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  status: QuoteStatus;
  createdAt: string;
  sentAt: string | null;
  acceptedAt: string | null;
  declinedAt: string | null;
  declineReason: string | null;
  validUntil: string | null;
  lastChasedAt: string | null;
  chaseCount: number;
  version: number;
}

export interface CalendarEntry {
  id: number;
  kind: "job" | "blocked";
  quoteId: number | null;
  customerId: number | null;
  start: string; // ISO instant (UTC)
  end: string;
  note: string;
}

export interface InboxItem {
  id: number;
  kind: "message" | "enquiry" | "callback" | "system";
  customerId: number | null;
  quoteId: number | null;
  fromPhone: string | null;
  text: string;
  urgent: boolean;
  createdAt: string;
  doneAt: string | null;
}

export interface SmsLog {
  id: number;
  direction: "in" | "out";
  toPhone: string;
  fromPhone: string;
  body: string;
  status: string;
  providerSid: string | null;
  error: string | null;
  createdAt: string;
}

export interface CallLog {
  id: number;
  callSid: string;
  sessionId: string | null;
  fromPhone: string;
  role: string;
  startedAt: string;
  endedAt: string | null;
  status: string | null;
  turns: number;
  firstTokenMsAvg: number | null;
  transcript: { who: string; text: string; at: string }[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT UNIQUE,
  address TEXT,
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  job_title TEXT NOT NULL,
  scope_notes TEXT NOT NULL DEFAULT '',
  labour_hours REAL NOT NULL DEFAULT 0,
  labour_rate_cents INTEGER NOT NULL,
  materials_cost_cents INTEGER NOT NULL DEFAULT 0,
  markup_pct REAL NOT NULL DEFAULT 0,
  extras_json TEXT NOT NULL DEFAULT '[]',
  callout_cents INTEGER NOT NULL DEFAULT 0,
  tax_rate_pct REAL NOT NULL DEFAULT 0,
  tax_label TEXT NOT NULL DEFAULT 'Tax',
  tax_base TEXT NOT NULL DEFAULT 'none',
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  sent_at TEXT,
  accepted_at TEXT,
  declined_at TEXT,
  decline_reason TEXT,
  valid_until TEXT,
  last_chased_at TEXT,
  chase_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS calendar (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  quote_id INTEGER,
  customer_id INTEGER,
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  customer_id INTEGER,
  quote_id INTEGER,
  from_phone TEXT,
  text TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE TABLE IF NOT EXISTS sms_log (
  id INTEGER PRIMARY KEY,
  direction TEXT NOT NULL,
  to_phone TEXT NOT NULL,
  from_phone TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  provider_sid TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY,
  call_sid TEXT NOT NULL,
  session_id TEXT,
  from_phone TEXT NOT NULL,
  role TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  first_token_ms_avg REAL,
  transcript_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS sms_threads (
  phone TEXT PRIMARY KEY,
  history_json TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
`;

type Row = Record<string, unknown>;

function toCustomer(r: Row): Customer {
  return {
    id: Number(r.id),
    name: String(r.name),
    phone: (r.phone as string) ?? null,
    address: (r.address as string) ?? null,
    notes: (r.notes as string) ?? null,
    createdAt: String(r.created_at),
  };
}
function toQuote(r: Row): Quote {
  return {
    id: Number(r.id),
    token: String(r.token),
    customerId: Number(r.customer_id),
    jobTitle: String(r.job_title),
    scopeNotes: String(r.scope_notes ?? ""),
    labourHours: Number(r.labour_hours),
    labourRateCents: Number(r.labour_rate_cents),
    materialsCostCents: Number(r.materials_cost_cents),
    markupPct: Number(r.markup_pct),
    extras: JSON.parse(String(r.extras_json ?? "[]")) as ExtraItem[],
    calloutCents: Number(r.callout_cents),
    taxRatePct: Number(r.tax_rate_pct),
    taxLabel: String(r.tax_label),
    taxBase: String(r.tax_base) as TaxBase,
    subtotalCents: Number(r.subtotal_cents),
    taxCents: Number(r.tax_cents),
    totalCents: Number(r.total_cents),
    status: String(r.status) as QuoteStatus,
    createdAt: String(r.created_at),
    sentAt: (r.sent_at as string) ?? null,
    acceptedAt: (r.accepted_at as string) ?? null,
    declinedAt: (r.declined_at as string) ?? null,
    declineReason: (r.decline_reason as string) ?? null,
    validUntil: (r.valid_until as string) ?? null,
    lastChasedAt: (r.last_chased_at as string) ?? null,
    chaseCount: Number(r.chase_count ?? 0),
    version: Number(r.version ?? 1),
  };
}
function toCal(r: Row): CalendarEntry {
  return {
    id: Number(r.id),
    kind: String(r.kind) as CalendarEntry["kind"],
    quoteId: r.quote_id == null ? null : Number(r.quote_id),
    customerId: r.customer_id == null ? null : Number(r.customer_id),
    start: String(r.start),
    end: String(r.end),
    note: String(r.note ?? ""),
  };
}
function toInbox(r: Row): InboxItem {
  return {
    id: Number(r.id),
    kind: String(r.kind) as InboxItem["kind"],
    customerId: r.customer_id == null ? null : Number(r.customer_id),
    quoteId: r.quote_id == null ? null : Number(r.quote_id),
    fromPhone: (r.from_phone as string) ?? null,
    text: String(r.text),
    urgent: Number(r.urgent) === 1,
    createdAt: String(r.created_at),
    doneAt: (r.done_at as string) ?? null,
  };
}

/** Last 10 digits, for loose phone matching ("(555) 123-0001" vs "+15551230001"). */
export function phoneKey(phone: string | null | undefined): string {
  return (phone ?? "").replace(/\D/g, "").slice(-10);
}

export class Store {
  readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    this.now = now;
  }

  private ts(): string {
    return this.now().toISOString();
  }

  close(): void {
    this.db.close();
  }

  // ---- customers
  getCustomer(id: number): Customer | null {
    const r = this.db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as Row | undefined;
    return r ? toCustomer(r) : null;
  }
  findCustomerByPhone(phone: string): Customer | null {
    const key = phoneKey(phone);
    if (key.length < 7) return null;
    const rows = this.db.prepare("SELECT * FROM customers WHERE phone IS NOT NULL").all() as Row[];
    const hit = rows.find((r) => phoneKey(String(r.phone)) === key);
    return hit ? toCustomer(hit) : null;
  }
  /** Case-insensitive match on name words or address; best matches first. */
  searchCustomers(query: string): Customer[] {
    const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
    if (!words.length) return [];
    const rows = (this.db.prepare("SELECT * FROM customers").all() as Row[]).map(toCustomer);
    const scored = rows
      .map((c) => {
        const hay = `${c.name} ${c.address ?? ""}`.toLowerCase();
        const score = words.filter((w) => hay.includes(w)).length;
        return { c, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.c.id - a.c.id);
    return scored.map((x) => x.c);
  }
  createCustomer(data: { name: string; phone?: string | null; address?: string | null; notes?: string | null }): Customer {
    const r = this.db
      .prepare("INSERT INTO customers (name, phone, address, notes, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *")
      .get(data.name, data.phone ?? null, data.address ?? null, data.notes ?? null, this.ts()) as Row;
    return toCustomer(r);
  }
  updateCustomer(id: number, data: Partial<Pick<Customer, "name" | "phone" | "address" | "notes">>): Customer {
    const cur = this.getCustomer(id);
    if (!cur) throw new Error(`customer ${id} not found`);
    const next = { ...cur, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) };
    this.db
      .prepare("UPDATE customers SET name = ?, phone = ?, address = ?, notes = ? WHERE id = ?")
      .run(next.name, next.phone, next.address, next.notes, id);
    return this.getCustomer(id)!;
  }

  // ---- quotes
  getQuote(id: number): Quote | null {
    const r = this.db.prepare("SELECT * FROM quotes WHERE id = ?").get(id) as Row | undefined;
    return r ? toQuote(r) : null;
  }
  getQuoteByToken(token: string): Quote | null {
    const r = this.db.prepare("SELECT * FROM quotes WHERE token = ?").get(token) as Row | undefined;
    return r ? toQuote(r) : null;
  }
  quotesForCustomer(customerId: number): Quote[] {
    return (this.db.prepare("SELECT * FROM quotes WHERE customer_id = ? ORDER BY id DESC").all(customerId) as Row[]).map(toQuote);
  }
  quotesByStatus(...statuses: QuoteStatus[]): Quote[] {
    const q = `SELECT * FROM quotes WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY id`;
    return (this.db.prepare(q).all(...statuses) as Row[]).map(toQuote);
  }
  createQuote(q: Omit<Quote, "id" | "token" | "createdAt" | "sentAt" | "acceptedAt" | "declinedAt" | "declineReason" | "lastChasedAt" | "chaseCount" | "version">): Quote {
    const token = randomBytes(9).toString("base64url");
    const r = this.db
      .prepare(
        `INSERT INTO quotes (token, customer_id, job_title, scope_notes, labour_hours, labour_rate_cents, materials_cost_cents,
          markup_pct, extras_json, callout_cents, tax_rate_pct, tax_label, tax_base, subtotal_cents, tax_cents, total_cents,
          status, created_at, valid_until)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        token, q.customerId, q.jobTitle, q.scopeNotes, q.labourHours, q.labourRateCents, q.materialsCostCents,
        q.markupPct, JSON.stringify(q.extras), q.calloutCents, q.taxRatePct, q.taxLabel, q.taxBase,
        q.subtotalCents, q.taxCents, q.totalCents, q.status, this.ts(), q.validUntil,
      ) as Row;
    return toQuote(r);
  }
  updateQuote(id: number, patch: Partial<Omit<Quote, "id" | "token">>): Quote {
    const map: Record<string, string> = {
      customerId: "customer_id", jobTitle: "job_title", scopeNotes: "scope_notes", labourHours: "labour_hours",
      labourRateCents: "labour_rate_cents", materialsCostCents: "materials_cost_cents", markupPct: "markup_pct",
      calloutCents: "callout_cents", taxRatePct: "tax_rate_pct", taxLabel: "tax_label", taxBase: "tax_base",
      subtotalCents: "subtotal_cents", taxCents: "tax_cents", totalCents: "total_cents", status: "status",
      sentAt: "sent_at", acceptedAt: "accepted_at", declinedAt: "declined_at", declineReason: "decline_reason",
      validUntil: "valid_until", lastChasedAt: "last_chased_at", chaseCount: "chase_count", version: "version",
    };
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (k === "extras") {
        sets.push("extras_json = ?");
        vals.push(JSON.stringify(v));
        continue;
      }
      const col = map[k];
      if (!col) throw new Error(`unknown quote field ${k}`);
      sets.push(`${col} = ?`);
      vals.push(v as string | number | null);
    }
    if (sets.length) this.db.prepare(`UPDATE quotes SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    return this.getQuote(id)!;
  }

  // ---- calendar
  addCalendar(e: Omit<CalendarEntry, "id">): CalendarEntry {
    const r = this.db
      .prepare("INSERT INTO calendar (kind, quote_id, customer_id, start, end, note) VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
      .get(e.kind, e.quoteId, e.customerId, e.start, e.end, e.note) as Row;
    return toCal(r);
  }
  removeCalendar(id: number): void {
    this.db.prepare("DELETE FROM calendar WHERE id = ?").run(id);
  }
  calendarBetween(startIso: string, endIso: string): CalendarEntry[] {
    return (
      this.db.prepare("SELECT * FROM calendar WHERE start < ? AND end > ? ORDER BY start").all(endIso, startIso) as Row[]
    ).map(toCal);
  }
  jobForQuote(quoteId: number): CalendarEntry | null {
    const r = this.db.prepare("SELECT * FROM calendar WHERE kind = 'job' AND quote_id = ? ORDER BY id DESC").get(quoteId) as Row | undefined;
    return r ? toCal(r) : null;
  }

  // ---- inbox (things the tradie should know about)
  addInbox(i: Omit<InboxItem, "id" | "createdAt" | "doneAt">): InboxItem {
    const r = this.db
      .prepare("INSERT INTO inbox (kind, customer_id, quote_id, from_phone, text, urgent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *")
      .get(i.kind, i.customerId, i.quoteId, i.fromPhone, i.text, i.urgent ? 1 : 0, this.ts()) as Row;
    return toInbox(r);
  }
  openInbox(): InboxItem[] {
    return (this.db.prepare("SELECT * FROM inbox WHERE done_at IS NULL ORDER BY id").all() as Row[]).map(toInbox);
  }
  markInboxDone(ids: number[]): void {
    const st = this.db.prepare("UPDATE inbox SET done_at = ? WHERE id = ?");
    for (const id of ids) st.run(this.ts(), id);
  }

  // ---- sms log
  logSms(s: Omit<SmsLog, "id" | "createdAt">): SmsLog {
    const r = this.db
      .prepare("INSERT INTO sms_log (direction, to_phone, from_phone, body, status, provider_sid, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
      .get(s.direction, s.toPhone, s.fromPhone, s.body, s.status, s.providerSid, s.error, this.ts()) as Row;
    return {
      id: Number(r.id), direction: s.direction, toPhone: s.toPhone, fromPhone: s.fromPhone, body: s.body,
      status: s.status, providerSid: s.providerSid, error: s.error, createdAt: String(r.created_at),
    };
  }
  /** Delivery status from Twilio's status callback (e.g. "delivered", "undelivered" + 30034). */
  updateSmsStatus(providerSid: string, status: string, error: string | null): void {
    this.db.prepare("UPDATE sms_log SET status = ?, error = COALESCE(?, error) WHERE provider_sid = ?").run(status, error, providerSid);
  }

  smsLog(limit = 50): SmsLog[] {
    return (this.db.prepare("SELECT * FROM sms_log ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => ({
      id: Number(r.id),
      direction: String(r.direction) as "in" | "out",
      toPhone: String(r.to_phone),
      fromPhone: String(r.from_phone),
      body: String(r.body),
      status: String(r.status),
      providerSid: (r.provider_sid as string) ?? null,
      error: (r.error as string) ?? null,
      createdAt: String(r.created_at),
    }));
  }

  // ---- call log
  startCall(c: { callSid: string; sessionId: string | null; fromPhone: string; role: string }): number {
    const r = this.db
      .prepare("INSERT INTO calls (call_sid, session_id, from_phone, role, started_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .get(c.callSid, c.sessionId, c.fromPhone, c.role, this.ts()) as Row;
    return Number(r.id);
  }
  finishCall(id: number, d: { status: string; turns: number; firstTokenMsAvg: number | null; transcript: CallLog["transcript"] }): void {
    this.db
      .prepare("UPDATE calls SET ended_at = ?, status = ?, turns = ?, first_token_ms_avg = ?, transcript_json = ? WHERE id = ?")
      .run(this.ts(), d.status, d.turns, d.firstTokenMsAvg, JSON.stringify(d.transcript), id);
  }
  recentCalls(limit = 20): CallLog[] {
    return (this.db.prepare("SELECT * FROM calls ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => ({
      id: Number(r.id),
      callSid: String(r.call_sid),
      sessionId: (r.session_id as string) ?? null,
      fromPhone: String(r.from_phone),
      role: String(r.role),
      startedAt: String(r.started_at),
      endedAt: (r.ended_at as string) ?? null,
      status: (r.status as string) ?? null,
      turns: Number(r.turns),
      firstTokenMsAvg: r.first_token_ms_avg == null ? null : Number(r.first_token_ms_avg),
      transcript: JSON.parse(String(r.transcript_json)),
    }));
  }

  // ---- sms conversation threads
  getThread(phone: string): { history: unknown[]; state: Record<string, unknown>; updatedAt: string } | null {
    const r = this.db.prepare("SELECT * FROM sms_threads WHERE phone = ?").get(phoneKey(phone)) as Row | undefined;
    if (!r) return null;
    return { history: JSON.parse(String(r.history_json)), state: JSON.parse(String(r.state_json)), updatedAt: String(r.updated_at) };
  }
  saveThread(phone: string, history: unknown[], state: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO sms_threads (phone, history_json, state_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(phone) DO UPDATE SET history_json = excluded.history_json, state_json = excluded.state_json, updated_at = excluded.updated_at`,
      )
      .run(phoneKey(phone), JSON.stringify(history), JSON.stringify(state), this.ts());
  }
}
