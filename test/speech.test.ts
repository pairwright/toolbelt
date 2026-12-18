import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeechNormalizer, heardPrefix } from "../src/voice/speech.ts";
import { Money } from "../src/domain/money.ts";

const money = new Money("USD", "en-US");

function streamThrough(tokens: string[]): { out: string[]; joined: string } {
  const n = new SpeechNormalizer(money);
  const out: string[] = [];
  for (const t of tokens) {
    const o = n.push(t);
    if (o) out.push(o);
  }
  const f = n.flush();
  if (f) out.push(f);
  return { out, joined: out.join("") };
}

test("normalizer turns currency split across tokens into words", () => {
  const { joined } = streamThrough(["The total is $", "1,", "234", ".50", " all", " up."]);
  assert.equal(joined, "The total is one thousand two hundred thirty-four dollars and fifty cents all up.");
});

test("normalizer strips markdown, list markers and [audio tags]", () => {
  const { joined } = streamThrough(["**Sure!** [laughs] Here", "'s the plan:\n", "- Labor ", "two hours\n", "- Materials 15% off"]);
  assert.equal(joined, "Sure! Here's the plan: Labor two hours. Materials fifteen percent off");
});

test("normalizer releases text promptly (only the trailing partial word is held)", () => {
  const n = new SpeechNormalizer(money);
  assert.equal(n.push("Got"), "");
  assert.equal(n.push(" it, Dave"), "Got it, ");
  assert.equal(n.push(". "), "Dave. ");
  assert.equal(n.flush(), "");
});

test("heardPrefix aligns Twilio's utteranceUntilInterrupt with what we sent", () => {
  const spoken = "Quote for Sarah: swap three downlights. Labor, two hours, one hundred ninety dollars; materials, one hundred three dollars.";
  assert.equal(heardPrefix(spoken, "Quote for Sarah swap three downlights labor two"), "Quote for Sarah: swap three downlights. Labor, two");
  // case / punctuation differences and a dropped word are tolerated
  assert.equal(heardPrefix(spoken, "quote for sarah, swap 3 downlights"), "Quote for Sarah: swap three downlights");
  // nothing heard
  assert.equal(heardPrefix(spoken, "", 0), "");
  // unalignable text falls back to the duration estimate (15 chars/s), snapped to a word boundary
  assert.equal(heardPrefix(spoken, "zzz qqq", 1000), "Quote for");
});
