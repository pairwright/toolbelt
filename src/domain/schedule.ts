// Availability and slot-finding in the business's own time zone (Temporal).
// Voice-friendly by design: we offer at most a couple of concrete options,
// spread over different days, instead of reading out a calendar.

import type { BusinessConfig } from "../config.ts";
import type { CalendarEntry } from "../db/store.ts";

export interface Slot {
  start: string; // ISO instant
  end: string;
  date: string; // YYYY-MM-DD local
  label: string; // "Tuesday, December 22 at 9 AM"
}

export type PartOfDay = "morning" | "afternoon" | "any";

const STEP_MIN = 30;

export function zoned(instant: Date | string, tz: string): Temporal.ZonedDateTime {
  const iso = typeof instant === "string" ? instant : instant.toISOString();
  return Temporal.Instant.from(iso).toZonedDateTimeISO(tz);
}

export function localDate(instant: Date | string, tz: string): string {
  return zoned(instant, tz).toPlainDate().toString();
}

export function dayBounds(date: string, tz: string): { start: string; end: string } {
  const d = Temporal.PlainDate.from(date);
  const s = d.toZonedDateTime({ timeZone: tz });
  const e = d.add({ days: 1 }).toZonedDateTime({ timeZone: tz });
  return { start: s.toInstant().toString(), end: e.toInstant().toString() };
}

export function timeLabel(instant: string, tz: string, locale: string): string {
  const s = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: tz }).format(new Date(instant));
  return s.replace(/:00(?=\s|$)/, "").replace(/\u202f/g, " ");
}

/** "today", "tomorrow", or "Tuesday, December 22". */
export function dayLabel(instant: string, tz: string, locale: string, now: Date): string {
  const today = Temporal.PlainDate.from(localDate(now, tz));
  const d = Temporal.PlainDate.from(localDate(instant, tz));
  const diff = today.until(d, { largestUnit: "days" }).days;
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  return new Intl.DateTimeFormat(locale, { weekday: "long", month: "long", day: "numeric", timeZone: tz }).format(new Date(instant));
}

export function slotLabel(instant: string, tz: string, locale: string, now: Date): string {
  return `${dayLabel(instant, tz, locale, now)} at ${timeLabel(instant, tz, locale)}`;
}

export function jobDurationMinutes(labourHours: number): number {
  const mins = Math.max(60, Math.ceil((labourHours * 60) / STEP_MIN) * STEP_MIN);
  return mins;
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export interface FindSlotsArgs {
  business: BusinessConfig;
  now: Date;
  durationMin: number;
  busy: CalendarEntry[];
  fromDate?: string; // YYYY-MM-DD, local
  partOfDay?: PartOfDay;
  count?: number;
  horizonDays?: number;
  minLeadMin?: number;
}

export function findSlots(a: FindSlotsArgs): Slot[] {
  const { business: b, now } = a;
  const tz = b.timezone;
  const count = a.count ?? 2;
  const horizon = a.horizonDays ?? 21;
  const lead = a.minLeadMin ?? 120;
  const part = a.partOfDay ?? "any";
  const earliest = now.getTime() + lead * 60_000;
  const bufferMs = b.travelBufferMin * 60_000;
  const busy = a.busy.map((e) => ({
    s: Date.parse(e.start) - (e.kind === "job" ? bufferMs : 0),
    e: Date.parse(e.end) + (e.kind === "job" ? bufferMs : 0),
  }));
  const today = Temporal.PlainDate.from(localDate(now, tz));
  let day = a.fromDate ? Temporal.PlainDate.from(a.fromDate) : today;
  if (Temporal.PlainDate.compare(day, today) < 0) day = today;
  const onlyThatDay = Boolean(a.fromDate);
  const out: Slot[] = [];
  const workStart = Temporal.PlainTime.from(b.workStart);
  const workEnd = Temporal.PlainTime.from(b.workEnd);
  const durMs = a.durationMin * 60_000;

  for (let i = 0; i < horizon && out.length < count; i++, day = day.add({ days: 1 })) {
    if (!b.workDays.includes(day.dayOfWeek)) continue;
    const dayStart = day.toZonedDateTime({ timeZone: tz, plainTime: workStart }).epochMilliseconds;
    const dayEnd = day.toZonedDateTime({ timeZone: tz, plainTime: workEnd }).epochMilliseconds;
    const noon = day.toZonedDateTime({ timeZone: tz, plainTime: Temporal.PlainTime.from("12:00") }).epochMilliseconds;
    const found: number[] = [];
    for (let t = dayStart; t + durMs <= dayEnd; t += STEP_MIN * 60_000) {
      if (t < earliest) continue;
      if (part === "morning" && t >= noon) continue;
      if (part === "afternoon" && t < noon) continue;
      if (busy.some((x) => overlaps(t, t + durMs, x.s, x.e))) continue;
      found.push(t);
    }
    if (!found.length) continue;
    // Spread options: one per day normally; on a requested day, offer a morning and an afternoon.
    const picks = onlyThatDay && i === 0 ? pickSpread(found, noon, count) : [found[0]!];
    for (const t of picks) {
      if (out.length >= count) break;
      const start = new Date(t).toISOString();
      out.push({ start, end: new Date(t + durMs).toISOString(), date: day.toString(), label: slotLabel(start, tz, b.locale, now) });
    }
  }
  return out;
}

function pickSpread(times: number[], noon: number, count: number): number[] {
  const morning = times.find((t) => t < noon);
  const afternoon = times.find((t) => t >= noon);
  const picks = [morning, afternoon].filter((t): t is number => t !== undefined);
  for (const t of times) if (picks.length < count && !picks.includes(t)) picks.push(t);
  return picks.slice(0, count).sort((x, y) => x - y);
}

/** Is `start` (ISO) a currently free slot for this duration? Used to validate a booking request. */
export function isFree(start: string, durationMin: number, busy: CalendarEntry[], b: BusinessConfig, now: Date): boolean {
  const t = Date.parse(start);
  if (Number.isNaN(t) || t < now.getTime()) return false;
  const z = zoned(start, b.timezone);
  if (!b.workDays.includes(z.dayOfWeek)) return false;
  const day = z.toPlainDate();
  const ws = day.toZonedDateTime({ timeZone: b.timezone, plainTime: Temporal.PlainTime.from(b.workStart) }).epochMilliseconds;
  const we = day.toZonedDateTime({ timeZone: b.timezone, plainTime: Temporal.PlainTime.from(b.workEnd) }).epochMilliseconds;
  const end = t + durationMin * 60_000;
  if (t < ws || end > we) return false;
  const bufferMs = b.travelBufferMin * 60_000;
  return !busy.some((e) => {
    const pad = e.kind === "job" ? bufferMs : 0;
    return overlaps(t, end, Date.parse(e.start) - pad, Date.parse(e.end) + pad);
  });
}
