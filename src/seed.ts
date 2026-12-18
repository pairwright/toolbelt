// Demo data, placed relative to "now" so the daily brief always has something
// to say: two jobs today, a quote that needs chasing, a fresh quote, an
// accepted-but-unbooked job, a customer message and a new enquiry.
// Phone numbers use the reserved 555-01xx range.

import type { Store } from "./db/store.ts";
import type { BackOffice } from "./domain/backoffice.ts";
import { localDate } from "./domain/schedule.ts";

export function seedDemo(store: Store, bo: BackOffice): boolean {
  const existing = store.db.prepare("SELECT COUNT(*) AS n FROM customers").get() as { n: number };
  if (Number(existing.n) > 0) return false;
  const b = bo.b;
  const now = bo.now();
  const tz = b.timezone;
  const today = Temporal.PlainDate.from(localDate(now, tz));
  const at = (d: Temporal.PlainDate, hhmm: string) => d.toZonedDateTime({ timeZone: tz, plainTime: Temporal.PlainTime.from(hhmm) }).toInstant().toString();
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

  const mk = (name: string, phone: string, address: string, job: string, hours: number, materials: number, status: "sent" | "accepted" | "booked", sentDaysAgo: number) => {
    const c = store.createCustomer({ name, phone, address });
    const r = bo.draftQuote({ customerName: name, customerPhone: phone, address, jobTitle: job, labourHours: hours, materialsCost: materials });
    const q = store.updateQuote(r.quoteId!, { status, sentAt: daysAgo(sentDaysAgo), acceptedAt: status === "sent" ? null : daysAgo(Math.max(0, sentDaysAgo - 1)) });
    return { c, q };
  };

  const priya = mk("Priya Patel", "+15550100103", "7 Elm Court", "Install ceiling fan", 2, 60, "booked", 6);
  store.addCalendar({ kind: "job", quoteId: priya.q.id, customerId: priya.c.id, start: at(today, "09:00"), end: at(today, "11:00"), note: priya.q.jobTitle });
  const tom = mk("Tom Rivera", "+15550100104", "210 Pine Road", "Replace two GFCI outlets", 1.5, 45, "booked", 8);
  store.addCalendar({ kind: "job", quoteId: tom.q.id, customerId: tom.c.id, start: at(today, "13:00"), end: at(today, "14:30"), note: tom.q.jobTitle });
  mk("Mike Johnson", "+15550100102", "48 Oak Avenue", "Panel upgrade to 200 amp", 10, 1200, "sent", 5);
  mk("Linda Brooks", "+15550100105", "19 Birch Lane", "EV charger install", 4, 650, "sent", 1);
  mk("Grace Kim", "+15550100106", "302 Cedar Street", "Add outdoor outlet", 2, 80, "accepted", 2);

  store.addInbox({ kind: "message", customerId: priya.c.id, quoteId: priya.q.id, fromPhone: priya.c.phone, text: "Priya asked if you can also look at the porch light while you're there.", urgent: false });
  const jake = store.createCustomer({ name: "Jake Morales", phone: "+15550100107", address: "33 Maple Drive" });
  store.addInbox({ kind: "enquiry", customerId: jake.id, quoteId: null, fromPhone: jake.phone, text: "New enquiry from Jake Morales at 33 Maple Drive: needs a circuit for a hot tub, call after 5.", urgent: false });
  return true;
}
