// Deterministic quote maths. The language model never does arithmetic: it
// passes the tradie's raw numbers ("two hours, ninety in materials") to a tool,
// and this module turns them into line items using the business's own rates.

import type { BusinessConfig, TaxBase } from "../config.ts";
import type { Money } from "./money.ts";

export interface ExtraItem {
  description: string;
  amountCents: number; // fixed price as charged to the customer
}

export interface PricingInput {
  labourHours: number;
  labourRateCents: number;
  materialsCostCents: number; // tradie's cost; markup is applied here
  materialsMarkupPct: number;
  extras: ExtraItem[];
  calloutCents: number;
  taxRatePct: number;
  taxLabel: string;
  taxBase: TaxBase;
  labourWord: string;
}

export interface LineItem {
  kind: "labour" | "materials" | "callout" | "extra";
  description: string;
  detail: string; // "2 hrs @ $95/hr"
  amountCents: number;
}

export interface PricedQuote {
  lines: LineItem[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  taxLine: string | null; // "Sales tax (6.25% on materials)"
}

export function pricingDefaults(b: BusinessConfig): Omit<PricingInput, "labourHours" | "materialsCostCents" | "extras"> {
  return {
    labourRateCents: b.labourRateCents,
    materialsMarkupPct: b.materialsMarkupPct,
    calloutCents: b.calloutFeeCents,
    taxRatePct: b.taxRatePct,
    taxLabel: b.taxLabel,
    taxBase: b.taxBase,
    labourWord: b.labourWord,
  };
}

function hoursText(h: number): string {
  const n = Number.isInteger(h) ? String(h) : String(Math.round(h * 100) / 100);
  return `${n} ${h === 1 ? "hr" : "hrs"}`;
}

export function priceQuote(input: PricingInput, money: Money): PricedQuote {
  const lines: LineItem[] = [];
  if (input.labourHours > 0) {
    lines.push({
      kind: "labour",
      description: input.labourWord,
      detail: `${hoursText(input.labourHours)} @ ${money.written(input.labourRateCents)}/hr`,
      amountCents: Math.round(input.labourHours * input.labourRateCents),
    });
  }
  if (input.materialsCostCents > 0) {
    lines.push({
      kind: "materials",
      description: "Materials",
      detail: "",
      amountCents: Math.round(input.materialsCostCents * (1 + input.materialsMarkupPct / 100)),
    });
  }
  for (const x of input.extras) {
    if (x.amountCents !== 0) lines.push({ kind: "extra", description: x.description, detail: "", amountCents: x.amountCents });
  }
  if (input.calloutCents > 0) {
    lines.push({ kind: "callout", description: "Call-out fee", detail: "", amountCents: input.calloutCents });
  }
  const subtotalCents = lines.reduce((s, l) => s + l.amountCents, 0);
  let taxable = 0;
  if (input.taxBase === "all") taxable = subtotalCents;
  else if (input.taxBase === "materials") taxable = lines.filter((l) => l.kind === "materials").reduce((s, l) => s + l.amountCents, 0);
  const taxCents = input.taxRatePct > 0 ? Math.round((taxable * input.taxRatePct) / 100) : 0;
  const taxLine =
    taxCents > 0
      ? `${input.taxLabel} (${input.taxRatePct}%${input.taxBase === "materials" ? " on materials" : ""})`
      : null;
  return { lines, subtotalCents, taxCents, totalCents: subtotalCents + taxCents, taxLine };
}

/** Plain-text itemisation for SMS. */
export function quoteText(p: PricedQuote, money: Money): string {
  const rows = p.lines.map((l) => `- ${l.description}${l.detail ? ` (${l.detail})` : ""}: ${money.written(l.amountCents)}`);
  if (p.taxLine) rows.push(`- ${p.taxLine}: ${money.written(p.taxCents)}`);
  rows.push(`Total: ${money.written(p.totalCents)}`);
  return rows.join("\n");
}

/** A sentence the agent can read aloud. Amounts are spoken words, not digits. */
export function quoteReadback(jobTitle: string, customerName: string, p: PricedQuote, money: Money, labourHours: number): string {
  const parts: string[] = [];
  for (const l of p.lines) {
    if (l.kind === "labour") {
      parts.push(`${l.description.toLowerCase()}, ${spokenHours(labourHours)}, ${money.spoken(l.amountCents)}`);
    } else {
      parts.push(`${l.description.toLowerCase()}, ${money.spoken(l.amountCents)}`);
    }
  }
  let body = parts.length > 1 ? `${parts.slice(0, -1).join("; ")}; and ${parts.at(-1)}` : parts[0] ?? "no items yet";
  if (p.taxLine) body += `, plus ${money.spoken(p.taxCents)} tax`;
  return `Quote for ${customerName}: ${jobTitle}. ${capitalise(body)}. Total ${money.spoken(p.totalCents)}.`;
}

export function spokenHours(h: number): string {
  if (h === 1) return "one hour";
  if (h === 0.5) return "half an hour";
  if (Number.isInteger(h)) return `${h} hours`;
  if (h % 1 === 0.5) return `${Math.floor(h)} and a half hours`;
  return `${Math.round(h * 100) / 100} hours`;
}
function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
