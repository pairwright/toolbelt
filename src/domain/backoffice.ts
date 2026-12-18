// Business operations shared by the voice agent's tools, the SMS handler and
// the web quote page. Everything that changes data or sends a text lives here,
// in plain deterministic code; the language model only decides *which* of
// these to call.

import type { Config } from "../config.ts";
import type { Customer, Quote, Store, CalendarEntry, InboxItem } from "../db/store.ts";
import { phoneKey } from "../db/store.ts";
import { Money } from "./money.ts";
import { priceQuote, pricingDefaults, quoteReadback, quoteText, type ExtraItem, type PricedQuote } from "./pricing.ts";
import { dayBounds, findSlots, isFree, jobDurationMinutes, localDate, slotLabel, timeLabel, type PartOfDay, type Slot } from "./schedule.ts";
import type { SmsSender } from "../sms/sender.ts";

export function normalizePhone(raw: string, countryCode = "1"): string | null {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (countryCode === "1") {
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
    return null;
  }
  if (digits.startsWith("0") && digits.length >= 9) return `+${countryCode}${digits.slice(1)}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

export function spokenDigits(s: string): string {
  return s.replace(/\D/g, "").split("").join(" ");
}

export interface DraftQuoteInput {
  quoteId?: number;
  customerName?: string;
  customerPhone?: string;
  address?: string;
  jobTitle?: string;
  scopeNotes?: string;
  labourHours?: number;
  materialsCost?: number; // dollars, tradie's cost
  extras?: { description: string; amount: number }[];
  includeCallout?: boolean;
}

export interface DraftQuoteResult {
  ok: boolean;
  quoteId?: number;
  missing: string[];
  question_hint?: string;
  candidates?: { name: string; address: string | null; phoneEnding: string | null }[];
  readback?: string;
  total?: string;
  textTo?: string;
}

export class BackOffice {
  readonly store: Store;
  readonly config: Config;
  readonly money: Money;
  readonly sms: SmsSender;
  readonly now: () => Date;
  readonly countryCode: string;

  constructor(opts: { store: Store; config: Config; sms: SmsSender; now?: () => Date; countryCode?: string }) {
    this.store = opts.store;
    this.config = opts.config;
    this.sms = opts.sms;
    this.now = opts.now ?? (() => new Date());
    this.money = new Money(opts.config.business.currency, opts.config.business.locale);
    this.countryCode = opts.countryCode ?? "1";
  }

  get b() {
    return this.config.business;
  }

  quoteUrl(q: Quote): string {
    return `${this.config.publicUrl}/q/${q.token}`;
  }

  priced(q: Quote): PricedQuote {
    return priceQuote(
      {
        labourHours: q.labourHours,
        labourRateCents: q.labourRateCents,
        materialsCostCents: q.materialsCostCents,
        materialsMarkupPct: q.markupPct,
        extras: q.extras,
        calloutCents: q.calloutCents,
        taxRatePct: q.taxRatePct,
        taxLabel: q.taxLabel,
        taxBase: q.taxBase,
        labourWord: this.b.labourWord,
      },
      this.money,
    );
  }

  // ------------------------------------------------------------------ quotes

  draftQuote(input: DraftQuoteInput): DraftQuoteResult {
    let quote = input.quoteId ? this.store.getQuote(input.quoteId) : null;
    if (input.quoteId && !quote) return { ok: false, missing: [], question_hint: `There is no quote number ${input.quoteId}.` };
    if (quote && ["accepted", "booked"].includes(quote.status)) {
      return { ok: false, missing: [], question_hint: "That quote was already accepted; changing it needs a new quote." };
    }

    // Resolve the customer.
    let customer: Customer | null = quote ? this.store.getCustomer(quote.customerId) : null;
    const phone = input.customerPhone ? normalizePhone(input.customerPhone, this.countryCode) : null;
    if (input.customerPhone && !phone) {
      return { ok: false, missing: ["customer_phone"], question_hint: `"${input.customerPhone}" doesn't look like a full phone number; ask for it again.` };
    }
    if (!customer && phone) customer = this.store.findCustomerByPhone(phone);
    if (!customer && input.customerName) {
      const hits = this.store.searchCustomers(input.customerName);
      const nameWords = input.customerName.toLowerCase().split(/\s+/).filter(Boolean);
      const strong = hits.filter((c) => nameWords.every((w) => c.name.toLowerCase().includes(w)));
      const sameAddress = input.address ? strong.filter((c) => (c.address ?? "").toLowerCase().includes(input.address!.toLowerCase().split(/\s+/)[0]!)) : [];
      if (sameAddress.length === 1) customer = sameAddress[0]!;
      else if (strong.length === 1 && (!input.address || !strong[0]!.address)) customer = strong[0]!;
      else if (strong.length > 1 && !input.address) {
        return {
          ok: false,
          missing: ["which_customer"],
          question_hint: "More than one customer has that name; ask which one (by street).",
          candidates: strong.slice(0, 3).map((c) => ({ name: c.name, address: c.address, phoneEnding: c.phone ? c.phone.slice(-4) : null })),
        };
      }
    }
    if (!customer) {
      if (!input.customerName) return { ok: false, missing: ["customer_name"], question_hint: "Ask who the quote is for." };
      customer = this.store.createCustomer({ name: titleCase(input.customerName), phone, address: input.address ?? null });
    } else {
      const patch: Partial<Customer> = {};
      if (phone && phoneKey(phone) !== phoneKey(customer.phone)) patch.phone = phone;
      if (input.address && !customer.address) patch.address = input.address;
      if (Object.keys(patch).length) customer = this.store.updateCustomer(customer.id, patch);
    }

    const defaults = pricingDefaults(this.b);
    const extras: ExtraItem[] | undefined = input.extras?.map((x) => ({ description: x.description, amountCents: Math.round(x.amount * 100) }));
    const fields = {
      customerId: customer.id,
      jobTitle: input.jobTitle ?? quote?.jobTitle ?? "",
      scopeNotes: input.scopeNotes ?? quote?.scopeNotes ?? "",
      labourHours: input.labourHours ?? quote?.labourHours ?? 0,
      materialsCostCents: input.materialsCost !== undefined ? Math.round(input.materialsCost * 100) : quote?.materialsCostCents ?? 0,
      extras: extras ?? quote?.extras ?? [],
      calloutCents: input.includeCallout === false ? 0 : quote?.calloutCents ?? defaults.calloutCents,
    };
    const priced = priceQuote(
      {
        ...defaults,
        labourRateCents: quote?.labourRateCents ?? defaults.labourRateCents,
        materialsMarkupPct: quote?.markupPct ?? defaults.materialsMarkupPct,
        labourHours: fields.labourHours,
        materialsCostCents: fields.materialsCostCents,
        extras: fields.extras,
        calloutCents: fields.calloutCents,
      },
      this.money,
    );
    const validUntil = new Date(this.now().getTime() + this.b.quoteValidDays * 86_400_000).toISOString();
    const record = {
      ...fields,
      labourRateCents: quote?.labourRateCents ?? defaults.labourRateCents,
      markupPct: quote?.markupPct ?? defaults.materialsMarkupPct,
      taxRatePct: defaults.taxRatePct,
      taxLabel: defaults.taxLabel,
      taxBase: defaults.taxBase,
      subtotalCents: priced.subtotalCents,
      taxCents: priced.taxCents,
      totalCents: priced.totalCents,
      validUntil,
    };
    if (quote) {
      quote = this.store.updateQuote(quote.id, { ...record, status: "draft", version: quote.status === "sent" ? quote.version + 1 : quote.version });
    } else {
      quote = this.store.createQuote({ ...record, status: "draft" });
    }

    const missing: string[] = [];
    if (!quote.jobTitle) missing.push("job_description");
    if (priced.lines.filter((l) => l.kind !== "callout").length === 0) missing.push("labor_hours_or_materials");
    if (!customer.phone) missing.push("customer_phone");
    if (!customer.address) missing.push("address");
    const firstName = customer.name.split(" ")[0]!;
    return {
      ok: true,
      quoteId: quote.id,
      missing,
      question_hint: missing.length ? `Still need: ${missing.join(", ")}. Ask for them in one short question.` : undefined,
      readback: missing.includes("job_description") || missing.includes("labor_hours_or_materials")
        ? undefined
        : quoteReadback(quote.jobTitle, firstName, priced, this.money, quote.labourHours),
      total: this.money.written(priced.totalCents),
      textTo: customer.phone ? `${firstName}'s number ending in ${spokenDigits(customer.phone.slice(-4))}` : undefined,
    };
  }

  quoteSmsBody(q: Quote, c: Customer): string {
    const first = c.name.split(" ")[0];
    const p = this.priced(q);
    const revised = q.version > 1 ? "updated " : "";
    return [
      `Hi ${first}, here's your ${revised}quote from ${this.b.tradieName} at ${this.b.businessName}:`,
      q.jobTitle + (c.address ? ` at ${c.address}` : ""),
      quoteText(p, this.money),
      `Details: ${this.quoteUrl(q)}`,
      `Reply YES to accept, or call or text this number with any questions.`,
    ].join("\n");
  }

  async sendQuote(quoteId: number): Promise<{ ok: boolean; message: string }> {
    const q = this.store.getQuote(quoteId);
    if (!q) return { ok: false, message: `No quote ${quoteId}.` };
    const c = this.store.getCustomer(q.customerId)!;
    if (!c.phone) return { ok: false, message: "No phone number for this customer yet." };
    if (!q.jobTitle || q.totalCents <= 0) return { ok: false, message: "The quote has no job or no priced items yet." };
    const res = await this.sms.send(c.phone, this.quoteSmsBody(q, c));
    if (!res.ok) {
      return { ok: false, message: `The text didn't go through (${res.error ?? "unknown error"}). The quote is saved as a draft.` };
    }
    this.store.updateQuote(q.id, { status: "sent", sentAt: this.now().toISOString() });
    return { ok: true, message: `Sent to ${c.name}.` };
  }

  async acceptQuote(quoteId: number, via: "call" | "sms" | "web"): Promise<{ ok: boolean; message: string; alreadyAccepted?: boolean }> {
    const q = this.store.getQuote(quoteId);
    if (!q) return { ok: false, message: "Quote not found." };
    if (q.status === "accepted" || q.status === "booked") return { ok: true, alreadyAccepted: true, message: "Already accepted." };
    if (q.status !== "sent") return { ok: false, message: `This quote can't be accepted (status: ${q.status}).` };
    if (q.validUntil && Date.parse(q.validUntil) < this.now().getTime()) {
      return { ok: false, message: `This quote expired; ${this.b.tradieName} needs to re-issue it.` };
    }
    this.store.updateQuote(q.id, { status: "accepted", acceptedAt: this.now().toISOString() });
    const c = this.store.getCustomer(q.customerId)!;
    await this.sms.send(this.b.tradiePhone, `${c.name} accepted the ${this.money.written(q.totalCents)} quote (${q.jobTitle}) by ${via}.`);
    return { ok: true, message: "Accepted." };
  }

  declineQuote(quoteId: number, reason: string): { ok: boolean } {
    const q = this.store.getQuote(quoteId);
    if (!q) return { ok: false };
    this.store.updateQuote(q.id, { status: "declined", declinedAt: this.now().toISOString(), declineReason: reason });
    const c = this.store.getCustomer(q.customerId)!;
    this.store.addInbox({ kind: "message", customerId: c.id, quoteId: q.id, fromPhone: c.phone, text: `${c.name} declined the quote for ${q.jobTitle}${reason ? `: ${reason}` : ""}.`, urgent: false });
    return { ok: true };
  }

  // --------------------------------------------------------------- schedule

  busy(): CalendarEntry[] {
    const now = this.now();
    return this.store.calendarBetween(new Date(now.getTime() - 86_400_000).toISOString(), new Date(now.getTime() + 60 * 86_400_000).toISOString());
  }

  /** Calendar time to hold. A job longer than a working day books its first day (the tradie plans the rest). */
  bookingMinutes(q: Quote): number {
    const [sh, sm] = this.b.workStart.split(":").map(Number);
    const [eh, em] = this.b.workEnd.split(":").map(Number);
    const day = eh! * 60 + em! - (sh! * 60 + sm!);
    return Math.min(jobDurationMinutes(q.labourHours), day);
  }

  offerSlots(quoteId: number, opts: { fromDate?: string; partOfDay?: PartOfDay } = {}): Slot[] {
    const q = this.store.getQuote(quoteId);
    if (!q) return [];
    const existing = this.store.jobForQuote(q.id);
    const busy = this.busy().filter((e) => !existing || e.id !== existing.id);
    return findSlots({
      business: this.b,
      now: this.now(),
      durationMin: this.bookingMinutes(q),
      busy,
      fromDate: opts.fromDate,
      partOfDay: opts.partOfDay,
      count: 2,
    });
  }

  async book(quoteId: number, startIso: string): Promise<{ ok: boolean; message: string; label?: string }> {
    const q = this.store.getQuote(quoteId);
    if (!q) return { ok: false, message: "Quote not found." };
    if (!["accepted", "booked", "sent"].includes(q.status)) return { ok: false, message: `Quote status is ${q.status}; it must be accepted first.` };
    if (q.status === "sent") {
      const acc = await this.acceptQuote(q.id, "call");
      if (!acc.ok) return { ok: false, message: acc.message };
    }
    const existing = this.store.jobForQuote(q.id);
    const busy = this.busy().filter((e) => !existing || e.id !== existing.id);
    const dur = this.bookingMinutes(q);
    if (!isFree(startIso, dur, busy, this.b, this.now())) {
      return { ok: false, message: "That time isn't available any more. Offer other slots." };
    }
    if (existing) this.store.removeCalendar(existing.id);
    const end = new Date(Date.parse(startIso) + dur * 60_000).toISOString();
    const c = this.store.getCustomer(q.customerId)!;
    this.store.addCalendar({ kind: "job", quoteId: q.id, customerId: c.id, start: new Date(startIso).toISOString(), end, note: q.jobTitle });
    this.store.updateQuote(q.id, { status: "booked" });
    const label = slotLabel(startIso, this.b.timezone, this.b.locale, this.now());
    const when = this.writtenWhen(startIso);
    const hours = q.labourHours ? ` (about ${q.labourHours} hr${q.labourHours === 1 ? "" : "s"})` : "";
    if (c.phone) {
      await this.sms.send(c.phone, `You're booked: ${this.b.tradieName} from ${this.b.businessName}, ${when}${hours}${c.address ? ` at ${c.address}` : ""}. Reply or call this number if you need to change it.`);
    }
    await this.sms.send(this.b.tradiePhone, `${existing ? "Rebooked" : "Booked"}: ${c.name} - ${q.jobTitle} - ${when}${c.address ? `, ${c.address}` : ""}. Quote ${this.money.written(q.totalCents)}.`);
    return { ok: true, message: existing ? "Rescheduled." : "Booked.", label };
  }

  writtenWhen(iso: string): string {
    const d = new Intl.DateTimeFormat(this.b.locale, { weekday: "short", month: "short", day: "numeric", timeZone: this.b.timezone }).format(new Date(iso));
    return `${d} at ${timeLabel(iso, this.b.timezone, this.b.locale)}`;
  }

  blockTime(date: string, start?: string, end?: string, reason = "Unavailable"): CalendarEntry {
    const tz = this.b.timezone;
    const day = Temporal.PlainDate.from(date);
    const s = day.toZonedDateTime({ timeZone: tz, plainTime: Temporal.PlainTime.from(start ?? "00:00") }).toInstant().toString();
    const e = end
      ? day.toZonedDateTime({ timeZone: tz, plainTime: Temporal.PlainTime.from(end) }).toInstant().toString()
      : day.add({ days: 1 }).toZonedDateTime({ timeZone: tz }).toInstant().toString();
    return this.store.addCalendar({ kind: "blocked", quoteId: null, customerId: null, start: s, end: e, note: reason });
  }

  // --------------------------------------------------------------- messages

  async messageTradie(fromCustomer: Customer | null, fromPhone: string, text: string, urgent: boolean, quoteId: number | null = null): Promise<InboxItem> {
    const item = this.store.addInbox({ kind: "message", customerId: fromCustomer?.id ?? null, quoteId, fromPhone, text, urgent });
    const who = fromCustomer ? fromCustomer.name : fromPhone;
    await this.sms.send(this.b.tradiePhone, `${urgent ? "URGENT - " : ""}Message from ${who} (${fromPhone}): ${text}`);
    return item;
  }

  async takeEnquiry(e: { name: string; phone: string; address?: string; job: string; bestTime?: string; urgent?: boolean }): Promise<Customer> {
    let c = this.store.findCustomerByPhone(e.phone);
    if (!c) c = this.store.createCustomer({ name: titleCase(e.name), phone: normalizePhone(e.phone, this.countryCode) ?? e.phone, address: e.address ?? null });
    else if (e.address && !c.address) c = this.store.updateCustomer(c.id, { address: e.address });
    const text = `New enquiry: ${c.name}${e.address ? `, ${e.address}` : ""} - ${e.job}${e.bestTime ? `. Best time: ${e.bestTime}` : ""}.`;
    this.store.addInbox({ kind: "enquiry", customerId: c.id, quoteId: null, fromPhone: e.phone, text, urgent: Boolean(e.urgent) });
    await this.sms.send(this.b.tradiePhone, `${e.urgent ? "URGENT - " : ""}${text} Call back: ${e.phone}`);
    return c;
  }

  async chaseQuote(quoteId: number, note?: string): Promise<{ ok: boolean; message: string }> {
    const q = this.store.getQuote(quoteId);
    if (!q) return { ok: false, message: "Quote not found." };
    if (q.status !== "sent") return { ok: false, message: `Quote is ${q.status}; nothing to chase.` };
    const c = this.store.getCustomer(q.customerId)!;
    if (!c.phone) return { ok: false, message: "No phone number for that customer." };
    const first = c.name.split(" ")[0];
    const body = `Hi ${first}, ${this.b.tradieName} from ${this.b.businessName} here, just checking in on the quote for ${lcFirst(q.jobTitle)} (${this.money.written(q.totalCents)}): ${this.quoteUrl(q)}${note ? `\n${note}` : ""}\nHappy to answer any questions. Reply YES to go ahead, or call this number.`;
    const res = await this.sms.send(c.phone, body);
    if (!res.ok) return { ok: false, message: `Text failed: ${res.error}` };
    this.store.updateQuote(q.id, { lastChasedAt: this.now().toISOString(), chaseCount: q.chaseCount + 1 });
    return { ok: true, message: `Follow-up sent to ${c.name}.` };
  }

  // ------------------------------------------------------------------ brief

  dailyBrief(date?: string) {
    const tz = this.b.timezone;
    const now = this.now();
    const day = date ?? localDate(now, tz);
    const { start, end } = dayBounds(day, tz);
    const jobs = this.store.calendarBetween(start, end).filter((e) => e.kind === "job");
    const blocked = this.store.calendarBetween(start, end).filter((e) => e.kind === "blocked");
    const jobInfo = jobs.map((j) => {
      const c = j.customerId ? this.store.getCustomer(j.customerId) : null;
      const q = j.quoteId ? this.store.getQuote(j.quoteId) : null;
      return {
        time: timeLabel(j.start, tz, this.b.locale),
        customer: c?.name ?? "unknown",
        address: c?.address ?? null,
        job: q?.jobTitle ?? j.note,
        phone: c?.phone ?? null,
      };
    });
    const ageDays = (iso: string | null) => (iso ? Math.floor((now.getTime() - Date.parse(iso)) / 86_400_000) : 0);
    const sent = this.store.quotesByStatus("sent").map((q) => ({
      quote_id: q.id,
      customer: this.store.getCustomer(q.customerId)!.name,
      job: q.jobTitle,
      total: this.money.written(q.totalCents),
      totalCents: q.totalCents,
      days_waiting: ageDays(q.sentAt),
      last_chased_days_ago: q.lastChasedAt ? ageDays(q.lastChasedAt) : null,
    }));
    const chase = sent.filter(
      (s) => s.days_waiting >= this.b.chaseAfterDays && (s.last_chased_days_ago === null || s.last_chased_days_ago >= this.b.chaseAfterDays),
    );
    const acceptedUnbooked = this.store.quotesByStatus("accepted").map((q) => ({
      quote_id: q.id,
      customer: this.store.getCustomer(q.customerId)!.name,
      job: q.jobTitle,
    }));
    const drafts = this.store.quotesByStatus("draft").map((q) => ({ quote_id: q.id, customer: this.store.getCustomer(q.customerId)!.name, job: q.jobTitle }));
    const inbox = this.store.openInbox();
    const isToday = day === localDate(now, tz);
    const dayWord = isToday ? "today" : slotLabel(start, tz, this.b.locale, now).split(" at ")[0];

    // A spoken summary, built in code so it is always accurate and complete.
    const lines: string[] = [];
    if (!jobInfo.length) lines.push(`No jobs booked ${dayWord}.`);
    else {
      lines.push(`${countWord(jobInfo.length, "job")} ${dayWord}.`);
      for (const j of jobInfo) lines.push(`${j.time}, ${j.customer}${j.address ? ` at ${j.address}` : ""}, ${j.job}.`);
    }
    if (blocked.length) lines.push(`You've blocked out time ${dayWord}: ${blocked.map((b) => b.note).join(", ")}.`);
    if (sent.length) {
      const sum = sent.reduce((s, q) => s + q.totalCents, 0);
      lines.push(`${countWord(sent.length, "quote")} waiting on an answer, worth ${this.money.spoken(sum)} all up.`);
    }
    for (const q of chase) {
      lines.push(`${q.customer}'s ${lcFirst(q.job)} quote has been sitting ${q.days_waiting} days.`);
    }
    if (acceptedUnbooked.length) lines.push(`${acceptedUnbooked.map((a) => a.customer).join(" and ")} accepted but ${acceptedUnbooked.length === 1 ? "hasn't" : "haven't"} booked a time.`);
    if (inbox.length) {
      lines.push(`${countWord(inbox.length, "new message")}.`);
      for (const m of inbox.slice(0, 4)) lines.push(m.text);
    }
    if (drafts.length) lines.push(`${countWord(drafts.length, "draft quote")} not sent yet.`);
    this.store.markInboxDone(inbox.map((m) => m.id));
    return {
      date: day,
      spoken: lines.join(" "),
      jobs: jobInfo,
      quotes_waiting: sent.map(({ totalCents: _t, ...rest }) => rest),
      suggest_chasing: chase.map((c) => ({ quote_id: c.quote_id, customer: c.customer })),
      accepted_not_booked: acceptedUnbooked,
      drafts,
      messages: inbox.map((m) => ({ text: m.text, from: m.fromPhone, urgent: m.urgent })),
    };
  }

  /** Short teaser for the tradie's greeting, e.g. "Two jobs today, one new message." */
  greetingTeaser(): string {
    const tz = this.b.timezone;
    const { start, end } = dayBounds(localDate(this.now(), tz), tz);
    const jobs = this.store.calendarBetween(start, end).filter((e) => e.kind === "job").length;
    const msgs = this.store.openInbox().length;
    const parts = [jobs ? `${countWord(jobs, "job").toLowerCase()} today` : "nothing booked today"];
    if (msgs) parts.push(countWord(msgs, "new message").toLowerCase());
    const s = parts.join(", ");
    return s.charAt(0).toUpperCase() + s.slice(1) + ".";
  }

  // ------------------------------------------------------- prompt context

  customerContext(c: Customer): string {
    const quotes = this.store.quotesForCustomer(c.id).filter((q) => q.status !== "draft" && q.status !== "cancelled");
    if (!quotes.length) return `${c.name} has no quotes on file.`;
    return quotes
      .map((q) => {
        const p = this.priced(q);
        const job = this.store.jobForQuote(q.id);
        const items = p.lines.map((l) => `${l.description}${l.detail ? ` (${l.detail})` : ""}: ${this.money.written(l.amountCents)}`);
        if (p.taxLine) items.push(`${p.taxLine}: ${this.money.written(p.taxCents)}`);
        return [
          `Quote #${q.id} - ${q.jobTitle}${c.address ? ` at ${c.address}` : ""}. Status: ${q.status}.`,
          `Sent: ${q.sentAt ? this.writtenWhen(q.sentAt).split(" at ")[0] : "not yet"}. Valid until: ${q.validUntil ? this.writtenWhen(q.validUntil).split(" at ")[0] : "n/a"}.`,
          `Items: ${items.join("; ")}. Total: ${this.money.written(p.totalCents)}.`,
          q.scopeNotes ? `Scope notes from ${this.b.tradieName}: ${q.scopeNotes}` : "",
          job ? `Booked for ${this.writtenWhen(job.start)} (${job.start}).` : "",
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n\n");
  }
}

function countWord(n: number, noun: string): string {
  const words = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
  const w = n <= 10 ? words[n]! : String(n);
  return `${w} ${noun}${n === 1 ? "" : "s"}`;
}

export function lcFirst(s: string): string {
  // keep acronyms ("LED", "GFCI") intact
  return /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

function titleCase(s: string): string {
  return s
    .trim()
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}
