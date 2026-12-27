import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSpokenReadings } from "../src/lib/spokenReadings.ts";

const readings = (text: string) => {
  const r = parseSpokenReadings(text);
  return "readings" in r ? r.readings : r.error;
};

test("several tenants in one sentence", () => {
  assert.deepEqual(readings("Saranya reading 15,918, Paati house 7400 and Mottai Maadi 2805"), {
    "Mani Saranya house": 15918, "Paati first house": 7400, "Maadi veedu": 2805,
  });
  assert.deepEqual(readings("Mani Saranya house 15918"), { "Mani Saranya house": 15918 });
});

test("Tamil script, with endings", () => {
  assert.deepEqual(readings("சுதாகருக்கு 9156 மாடி வீடு 2805 மணி சரண்யா 15918"), {
    Sudhaagar: 9156, "Maadi veedu": 2805, "Mani Saranya house": 15918,
  });
});

test("numbers that dictation split up", () => {
  assert.deepEqual(readings("Sudhakar 9 1 5 6 Saranya 15 918"), { Sudhaagar: 9156, "Mani Saranya house": 15918 });
});

test("anything unclear is refused, not guessed", () => {
  assert.match(readings("Sudhakar 9156 Kumar 500") as string, /more than one number for Sudhaagar/);
  assert.match(readings("9156 Sudhakar") as string, /Say the name before/);
  assert.match(readings("Sudhakar") as string, /no reading for Sudhaagar/);
  assert.match(readings("Sudhakar 9156 Sudhakar 9200") as string, /named twice/);
  assert.match(readings("hello") as string, /No tenant's name/);
});
