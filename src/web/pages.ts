// Two small server-rendered pages: the customer's quote (linked from the SMS)
// and a read-only admin view that's handy on screen while filming the demo.

import type { BackOffice } from "../domain/backoffice.ts";
import type { Quote } from "../db/store.ts";
import { xmlEscape as esc } from "../voice/twiml.ts";

const CSS = `
:root{--ink:#1d2327;--muted:#5d6870;--line:#e3e6e8;--accent:#e8590c;--ok:#2b8a3e;--bg:#f6f4f0}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:560px;margin:0 auto;padding:24px 16px 48px}
.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:20px;margin-top:16px}
h1{font-size:22px;margin:0}h2{font-size:15px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:0 0 8px}
.biz{font-weight:700;color:var(--accent);letter-spacing:.02em}.muted{color:var(--muted)}
table{width:100%;border-collapse:collapse}td{padding:8px 0;border-bottom:1px solid var(--line);vertical-align:top}
td.amt{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
tr.total td{border-bottom:0;font-weight:700;font-size:20px;padding-top:12px}
.badge{display:inline-block;padding:2px 10px;border-radius:99px;font-size:13px;font-weight:600;background:#fff4e6;color:var(--accent)}
.badge.ok{background:#ebfbee;color:var(--ok)}
button{width:100%;padding:14px;border:0;border-radius:10px;background:var(--accent);color:#fff;font-size:17px;font-weight:700;cursor:pointer}
.wide{max-width:1100px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
.small{font-size:13px}pre{white-space:pre-wrap;font:13px/1.4 ui-monospace,monospace;margin:0}
`;

function page(title: string, body: string, opts: { refresh?: number } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${
    opts.refresh ? `<meta http-equiv="refresh" content="${opts.refresh}">` : ""
  }<title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`;
}

export function quotePage(bo: BackOffice, q: Quote, flash?: string): string {
  const c = bo.store.getCustomer(q.customerId)!;
  const p = bo.priced(q);
  const job = bo.store.jobForQuote(q.id);
  const status =
    q.status === "booked" && job
      ? `<span class="badge ok">Booked ${esc(bo.writtenWhen(job.start))}</span>`
      : q.status === "accepted"
        ? `<span class="badge ok">Accepted</span>`
        : q.status === "sent"
          ? `<span class="badge">Awaiting your OK</span>`
          : `<span class="badge">${esc(q.status)}</span>`;
  const rows = p.lines
    .map((l) => `<tr><td>${esc(l.description)}${l.detail ? `<div class="muted small">${esc(l.detail)}</div>` : ""}</td><td class="amt">${esc(bo.money.written(l.amountCents))}</td></tr>`)
    .join("");
  const tax = p.taxLine ? `<tr><td>${esc(p.taxLine)}</td><td class="amt">${esc(bo.money.written(p.taxCents))}</td></tr>` : "";
  const accept =
    q.status === "sent"
      ? `<form method="post" action="/q/${esc(q.token)}/accept" class="card"><button type="submit">Accept quote</button><p class="muted small">Or reply YES to the text, or call ${esc(bo.config.twilio.phoneNumber)} to ask questions and book a time.</p></form>`
      : "";
  return page(
    `Quote - ${bo.b.businessName}`,
    `<main><div class="biz">${esc(bo.b.businessName)}</div><h1>${esc(q.jobTitle)}</h1>
    <p class="muted">For ${esc(c.name)}${c.address ? `, ${esc(c.address)}` : ""} &middot; Quote #${q.id}${q.version > 1 ? ` (v${q.version})` : ""}</p>
    ${flash ? `<div class="card"><strong>${esc(flash)}</strong></div>` : ""}
    <div class="card"><h2>Quote ${status}</h2><table>${rows}${tax}<tr class="total"><td>Total</td><td class="amt">${esc(bo.money.written(p.totalCents))}</td></tr></table>
    ${q.scopeNotes ? `<p class="muted small">${esc(q.scopeNotes)}</p>` : ""}
    ${q.validUntil ? `<p class="muted small">Valid until ${esc(bo.writtenWhen(q.validUntil).split(" at ")[0]!)}.</p>` : ""}</div>
    ${accept}
    <p class="muted small">Questions? Call or text ${esc(bo.config.twilio.phoneNumber)} any time. ${esc(bo.b.tradieName)}'s assistant answers when ${esc(bo.b.tradieName)} is on a job.</p></main>`,
  );
}

export function adminPage(bo: BackOffice): string {
  const s = bo.store;
  const quotes = [...s.quotesByStatus("draft", "sent", "accepted", "booked", "declined")].reverse().slice(0, 15);
  const qrows = quotes
    .map((q) => {
      const c = s.getCustomer(q.customerId)!;
      return `<tr><td>#${q.id} ${esc(c.name)}<div class="muted small">${esc(q.jobTitle)}</div></td><td>${esc(q.status)}</td><td class="amt">${esc(bo.money.written(q.totalCents))}</td></tr>`;
    })
    .join("");
  const now = bo.now();
  const cal = s
    .calendarBetween(new Date(now.getTime() - 86_400_000).toISOString(), new Date(now.getTime() + 14 * 86_400_000).toISOString())
    .map((e) => {
      const c = e.customerId ? s.getCustomer(e.customerId) : null;
      return `<tr><td>${esc(bo.writtenWhen(e.start))}</td><td>${esc(e.kind === "job" ? `${c?.name ?? ""} - ${e.note}` : `Blocked: ${e.note}`)}</td></tr>`;
    })
    .join("");
  const sms = s
    .smsLog(12)
    .map((m) => `<tr><td class="small">${m.direction === "out" ? "&rarr; " + esc(m.toPhone) : "&larr; " + esc(m.fromPhone)}<div class="muted">${esc(m.status)}${m.error ? " " + esc(m.error) : ""}</div></td><td><pre>${esc(m.body)}</pre></td></tr>`)
    .join("");
  const calls = s
    .recentCalls(6)
    .map(
      (c) =>
        `<tr><td class="small">${esc(c.role)}<div class="muted">${esc(c.fromPhone)}</div><div class="muted">${c.firstTokenMsAvg ? `${Math.round(c.firstTokenMsAvg)} ms to first word` : ""}</div></td><td><pre>${esc(
          c.transcript.map((t) => `${t.who === "caller" ? "Caller" : "Agent"}: ${t.text}`).join("\n"),
        )}</pre></td></tr>`,
    )
    .join("");
  const inbox = s
    .openInbox()
    .map((i) => `<tr><td>${i.urgent ? "<strong>URGENT</strong> " : ""}${esc(i.text)}</td></tr>`)
    .join("");
  return page(
    `${bo.b.businessName} - back office`,
    `<main class="wide"><div class="biz">${esc(bo.b.businessName)}</div><h1>Back office</h1><p class="muted small">Auto-refreshes every 3 seconds.</p>
    <div class="grid">
    <div class="card"><h2>Quotes</h2><table>${qrows || "<tr><td>None</td></tr>"}</table></div>
    <div class="card"><h2>Calendar</h2><table>${cal || "<tr><td>Nothing booked</td></tr>"}</table></div>
    <div class="card"><h2>Unread for ${esc(bo.b.tradieName)}</h2><table>${inbox || "<tr><td>All caught up</td></tr>"}</table></div>
    <div class="card"><h2>Texts</h2><table>${sms || "<tr><td>None yet</td></tr>"}</table></div>
    <div class="card" style="grid-column:1/-1"><h2>Recent calls</h2><table>${calls || "<tr><td>None yet</td></tr>"}</table></div>
    </div></main>`,
    { refresh: 3 },
  );
}
