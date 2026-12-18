import { test } from "node:test";
import assert from "node:assert/strict";
import { Money, numberToWords } from "../src/domain/money.ts";
import { priceQuote, quoteReadback, quoteText, pricingDefaults } from "../src/domain/pricing.ts";
import { findSlots, isFree, jobDurationMinutes } from "../src/domain/schedule.ts";
import { normalizePhone } from "../src/domain/backoffice.ts";
import { validateInput } from "../src/agent/validate.ts";
import { testConfig, NOW } from "./helpers.ts";
import type { CalendarEntry } from "../src/db/store.ts";

const usd = new Money("USD", "en-US");

test("numbers and money are spoken the way a person says them", () => {
  assert.equal(numberToWords(0), "zero");
  assert.equal(numberToWords(21), "twenty-one");
  assert.equal(numberToWords(1850), "one thousand eight hundred fifty");
  assert.equal(numberToWords(105, true), "one hundred and five");
  assert.equal(usd.spoken(29997), "two hundred ninety-nine dollars and ninety-seven cents");
  assert.equal(usd.spoken(100), "one dollar");
  assert.equal(usd.spoken(5), "five cents");
  assert.equal(usd.written(123450), "$1,234.50");
  assert.equal(new Money("GBP", "en-GB").spoken(10501), "one hundred and five pounds and one penny");
});

test("quote maths: labor x rate, materials marked up, tax on materials only", () => {
  const b = testConfig().business; // $95/hr, 15% markup, 6.25% sales tax on materials
  const p = priceQuote({ ...pricingDefaults(b), labourHours: 2, materialsCostCents: 9000, extras: [] }, usd);
  assert.deepEqual(
    p.lines.map((l) => [l.kind, l.amountCents]),
    [
      ["labour", 19000],
      ["materials", 10350],
    ],
  );
  assert.equal(p.taxCents, 647); // 6.25% of 103.50 = 6.47
  assert.equal(p.totalCents, 19000 + 10350 + 647);
  assert.match(quoteText(p, usd), /Labor \(2 hrs @ \$95\.00\/hr\): \$190\.00/);
  assert.match(quoteText(p, usd), /Total: \$299\.97/);
  const spoken = quoteReadback("Swap three downlights", "Sarah", p, usd, 2);
  assert.equal(
    spoken,
    "Quote for Sarah: Swap three downlights. Labor, 2 hours, one hundred ninety dollars; and materials, one hundred three dollars and fifty cents, plus six dollars and forty-seven cents tax. Total two hundred ninety-nine dollars and ninety-seven cents.",
  );
  assert.doesNotMatch(spoken, /\$|\d+\.\d/); // nothing a TTS engine could misread as a decimal
});

test("tax on the whole job, call-out fee and extras", () => {
  const b = { ...testConfig().business, taxBase: "all" as const, taxRatePct: 10, calloutFeeCents: 5000 };
  const p = priceQuote({ ...pricingDefaults(b), labourHours: 1, materialsCostCents: 0, extras: [{ description: "Permit", amountCents: 7500 }] }, usd);
  assert.equal(p.subtotalCents, 9500 + 7500 + 5000);
  assert.equal(p.taxCents, 2200);
  assert.equal(p.taxLine, "Sales tax (10%)");
});

test("spoken phone numbers normalise to E.164", () => {
  assert.equal(normalizePhone("555-020-1234"), "+15550201234");
  assert.equal(normalizePhone("(555) 020 1234"), "+15550201234");
  assert.equal(normalizePhone("1 555 020 1234"), "+15550201234");
  assert.equal(normalizePhone("555 0201"), null);
  assert.equal(normalizePhone("0412 345 678", "61"), "+61412345678");
});

test("slot finder: working hours, existing jobs + travel buffer, spread across days", () => {
  const b = testConfig().business; // Mon-Fri 08:00-17:00 America/New_York, 30 min travel buffer
  // NOW = Tue 12 Jan 2027 10:00 local. Two-hour lead -> earliest 12:00 today.
  const busy: CalendarEntry[] = [
    { id: 1, kind: "job", quoteId: 1, customerId: 1, start: "2027-01-12T17:00:00Z", end: "2027-01-12T19:00:00Z", note: "" }, // 12:00-14:00 local
  ];
  const slots = findSlots({ business: b, now: NOW, durationMin: 120, busy });
  assert.equal(slots.length, 2);
  // 12:00-14:00 is taken and needs 30 min either side -> 14:30 earliest; 14:30+2h = 16:30 fits before 17:00.
  assert.equal(slots[0]!.start, "2027-01-12T19:30:00.000Z");
  assert.equal(slots[0]!.label, "today at 2:30 PM");
  assert.equal(slots[1]!.label, "tomorrow at 8 AM");
  // Weekend skipped: asking for Saturday gives Monday.
  const sat = findSlots({ business: b, now: NOW, durationMin: 60, busy: [], fromDate: "2027-01-16" });
  assert.match(sat[0]!.label, /^Monday, January 18 at 8 AM$/);
  // A requested day gets a morning and an afternoon option.
  const thu = findSlots({ business: b, now: NOW, durationMin: 60, busy: [], fromDate: "2027-01-14", partOfDay: "any" });
  assert.deepEqual(thu.map((s) => s.label), ["Thursday, January 14 at 8 AM", "Thursday, January 14 at 12 PM"]);
  assert.equal(jobDurationMinutes(1.5), 90);
  assert.equal(jobDurationMinutes(0.25), 60);
  assert.equal(isFree("2027-01-12T17:30:00Z", 60, busy, b, NOW), false);
  assert.equal(isFree("2027-01-13T13:00:00Z", 60, busy, b, NOW), true); // Wed 08:00 local
  assert.equal(isFree("2027-01-16T15:00:00Z", 60, busy, b, NOW), false); // Saturday
});

test("tool input validation catches what eager streaming no longer checks", () => {
  const schema = {
    type: "object",
    properties: { quote_id: { type: "integer" }, part: { type: "string", enum: ["morning", "afternoon"] }, hours: { type: "number", minimum: 0 } },
    required: ["quote_id"],
    additionalProperties: false,
  };
  assert.deepEqual(validateInput(schema, { quote_id: 3 }), []);
  assert.deepEqual(validateInput(schema, {}), ["input.quote_id is required"]);
  assert.deepEqual(validateInput(schema, { quote_id: "3" }), ["input.quote_id must be an integer"]);
  assert.deepEqual(validateInput(schema, { quote_id: 1, part: "evening" }), ["input.part must be one of morning, afternoon"]);
  assert.deepEqual(validateInput(schema, { quote_id: 1, hours: -1 }), ["input.hours must be >= 0"]);
  assert.deepEqual(validateInput(schema, { quote_id: 1, extra: true }), ["input.extra is not allowed"]);
});
