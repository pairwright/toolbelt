// Money is always integer cents. Two renderings: written (for SMS / web) and
// spoken (for TTS: "two hundred ninety-nine dollars and ninety-seven cents"),
// because TTS engines mispronounce "$299.97" often enough to matter on a call.

const ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function under1000(n: number, useAnd: boolean): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h > 0) parts.push(`${ONES[h]} hundred`);
  if (rest > 0) {
    if (h > 0 && useAnd) parts.push("and");
    if (rest < 20) parts.push(ONES[rest]!);
    else {
      const t = Math.floor(rest / 10);
      const o = rest % 10;
      parts.push(o ? `${TENS[t]}-${ONES[o]}` : TENS[t]!);
    }
  }
  return parts.join(" ");
}

/** Integer to English words. `britishAnd` gives "one hundred and five". */
export function numberToWords(n: number, britishAnd = false): string {
  if (!Number.isInteger(n)) throw new Error(`numberToWords needs an integer, got ${n}`);
  if (n < 0) return `minus ${numberToWords(-n, britishAnd)}`;
  if (n === 0) return "zero";
  const scales: [number, string][] = [
    [1_000_000_000, "billion"],
    [1_000_000, "million"],
    [1_000, "thousand"],
  ];
  const parts: string[] = [];
  let rest = n;
  for (const [size, name] of scales) {
    if (rest >= size) {
      parts.push(`${under1000(Math.floor(rest / size), britishAnd)} ${name}`);
      rest %= size;
    }
  }
  if (rest > 0) {
    if (parts.length && rest < 100 && britishAnd) parts.push("and");
    parts.push(under1000(rest, britishAnd));
  }
  return parts.join(" ");
}

interface CurrencyWords {
  major: [string, string];
  minor: [string, string];
}
const CURRENCY_WORDS: Record<string, CurrencyWords> = {
  USD: { major: ["dollar", "dollars"], minor: ["cent", "cents"] },
  CAD: { major: ["dollar", "dollars"], minor: ["cent", "cents"] },
  AUD: { major: ["dollar", "dollars"], minor: ["cent", "cents"] },
  NZD: { major: ["dollar", "dollars"], minor: ["cent", "cents"] },
  GBP: { major: ["pound", "pounds"], minor: ["penny", "pence"] },
  EUR: { major: ["euro", "euros"], minor: ["cent", "cents"] },
  IEP: { major: ["euro", "euros"], minor: ["cent", "cents"] },
};

export class Money {
  readonly currency: string;
  readonly locale: string;
  private readonly fmt: Intl.NumberFormat;
  constructor(currency: string, locale: string) {
    this.currency = currency;
    this.locale = locale;
    this.fmt = new Intl.NumberFormat(locale, { style: "currency", currency });
  }
  /** "$1,234.50" */
  written(cents: number): string {
    return this.fmt.format(cents / 100);
  }
  /** "one thousand two hundred thirty-four dollars and fifty cents" */
  spoken(cents: number): string {
    const words = CURRENCY_WORDS[this.currency] ?? { major: [this.currency, this.currency], minor: ["cent", "cents"] };
    const british = this.locale !== "en-US";
    const neg = cents < 0;
    const abs = Math.abs(Math.round(cents));
    const major = Math.floor(abs / 100);
    const minor = abs % 100;
    const parts: string[] = [];
    if (major > 0 || minor === 0) {
      parts.push(`${numberToWords(major, british)} ${major === 1 ? words.major[0] : words.major[1]}`);
    }
    if (minor > 0) {
      parts.push(`${numberToWords(minor, british)} ${minor === 1 ? words.minor[0] : words.minor[1]}`);
    }
    return (neg ? "minus " : "") + parts.join(" and ");
  }
  /** Currency symbol as written in this locale, e.g. "$", "£", "A$". */
  symbol(): string {
    const part = this.fmt.formatToParts(1).find((p) => p.type === "currency");
    return part?.value ?? "$";
  }
}

/** Parse "$1,234.50" / "1234.5" / "90" into cents. Returns null if not a number. */
export function parseMoneyToCents(text: string): number | null {
  const cleaned = text.replace(/[^0-9.\-]/g, "");
  if (!cleaned || cleaned === "." || cleaned === "-") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
