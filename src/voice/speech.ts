// Text that goes to TTS passes through here, token by token.
//
// 1. SpeechNormalizer: a streaming transform that turns LLM output into
//    something a TTS engine says well (money as words, no markdown, no
//    [bracketed] text that ElevenLabs v3/v4 would treat as an audio tag).
//    It holds back only the trailing partial word, so it adds ~one token of
//    latency.
// 2. heardPrefix(): given what we sent and Twilio's `utteranceUntilInterrupt`,
//    work out how much of our reply the caller actually heard, so the
//    conversation history can be truncated to that.

import type { Money } from "../domain/money.ts";
import { numberToWords } from "../domain/money.ts";

export class SpeechNormalizer {
  private pending = "";
  private readonly money: Money;
  private readonly symbolRe: RegExp;
  private atLineStart = true;

  constructor(money: Money) {
    this.money = money;
    const sym = money.symbol().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // "$1,234.50", "$90", "US$5"
    this.symbolRe = new RegExp(`(?:${sym}|\\$)\\s?(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d{1,2}))?`, "g");
  }

  /** Feed raw model text; returns text safe to send to TTS now (may be ""). */
  push(text: string): string {
    this.pending += text;
    // Don't release an unclosed [bracket] (unless it is getting absurdly long).
    const open = this.pending.lastIndexOf("[");
    const holdFrom = open > this.pending.lastIndexOf("]") && this.pending.length - open < 80 ? open : this.pending.length;
    // Release up to the last whitespace before holdFrom.
    const region = this.pending.slice(0, holdFrom);
    const cut = Math.max(region.lastIndexOf(" "), region.lastIndexOf("\n"));
    if (cut < 0) return "";
    const ready = this.pending.slice(0, cut + 1);
    this.pending = this.pending.slice(cut + 1);
    return this.normalize(ready);
  }

  /** End of reply: release everything. */
  flush(): string {
    const rest = this.pending;
    this.pending = "";
    return this.normalize(rest);
  }

  normalize(s: string): string {
    let out = s;
    out = out.replace(/\[[^\]]*\]/g, ""); // audio-tag lookalikes / stage directions
    out = out.replace(/[\[\]]/g, "");
    out = out.replace(/```[\s\S]*?```/g, "");
    out = out.replace(/[`*_#>]+/g, "");
    // bullets / numbered list markers at the start of a line -> sentence break
    if (this.atLineStart) out = out.replace(/^\s*(?:[-•]|\d+[.)])\s+/, "");
    out = out.replace(/\n\s*(?:[-•]|\d+[.)])\s+/g, "\n");
    // a line break is a pause: make it a sentence end unless punctuated already
    out = out.replace(/([^.!?:;,\s])[ \t]*\n+/g, "$1. ");
    out = out.replace(/\n+/g, " ");
    out = out.replace(this.symbolRe, (_m, whole: string, frac?: string) => {
      const cents = Number(whole.replace(/,/g, "")) * 100 + (frac ? Number(frac.padEnd(2, "0")) : 0);
      return this.money.spoken(cents);
    });
    out = out.replace(/(\d+(?:\.\d+)?)\s?%/g, (_m, n: string) => `${spokenNumber(n)} percent`);
    out = out.replace(/\s&\s/g, " and ");
    out = out.replace(/\be\.g\./gi, "for example").replace(/\bi\.e\./gi, "that is");
    out = out.replace(/ {2,}/g, " ");
    if (s.length) this.atLineStart = /\n\s*$/.test(s);
    return out;
  }
}

function spokenNumber(n: string): string {
  if (/^\d+$/.test(n)) return numberToWords(Number(n));
  const [a, b] = n.split(".");
  return `${numberToWords(Number(a))} point ${b!.split("").map((d) => numberToWords(Number(d))).join(" ")}`;
}

function words(s: string): { w: string; end: number }[] {
  const out: { w: string; end: number }[] = [];
  const re = /[\p{L}\p{N}']+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push({ w: m[0].toLowerCase().replace(/'/g, ""), end: m.index + m[0].length });
  return out;
}

/**
 * How much of `spoken` did the caller hear, given Twilio's
 * `utteranceUntilInterrupt`? Returns a prefix of `spoken`.
 *
 * Matching is word-based and tolerant (TTS may have expanded or dropped
 * punctuation). If the utterance can't be aligned, fall back to an estimate
 * from `durationUntilInterruptMs` at a typical speaking rate.
 */
export function heardPrefix(spoken: string, utterance: string, durationMs?: number, charsPerSecond = 15): string {
  const sw = words(spoken);
  const uw = words(utterance ?? "");
  if (uw.length && sw.length) {
    // Greedy in-order alignment: walk spoken words, advance through utterance words.
    let j = 0;
    let lastEnd = -1;
    let misses = 0;
    for (let i = 0; i < sw.length && j < uw.length; i++) {
      if (sw[i]!.w === uw[j]!.w) {
        lastEnd = sw[i]!.end;
        j++;
        misses = 0;
      } else if (j + 1 < uw.length && sw[i]!.w === uw[j + 1]!.w) {
        // utterance had an extra word (STT/TTS mismatch)
        lastEnd = sw[i]!.end;
        j += 2;
        misses = 0;
      } else if (++misses > 3) {
        break;
      }
    }
    if (lastEnd > 0 && j >= Math.ceil(uw.length * 0.6)) return spoken.slice(0, lastEnd);
  }
  let approx = 0;
  if (durationMs !== undefined && durationMs > 0) approx = Math.round((durationMs / 1000) * charsPerSecond);
  else if (uw.length) approx = (utterance ?? "").length;
  if (approx <= 0) return "";
  approx = Math.min(spoken.length, approx);
  if (approx === spoken.length) return spoken;
  const cut = spoken.lastIndexOf(" ", approx); // snap back to a word boundary
  return spoken.slice(0, cut > 0 ? cut : approx);
}
