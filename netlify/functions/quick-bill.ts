import type { Handler } from "@netlify/functions";
import { checkAppKey } from "../lib/auth.ts";
import { ISO_DATE, makeBills, todayInIndia } from "../lib/bills.ts";
import { parseSpokenReadings } from "../../src/lib/spokenReadings.ts";

// Makes bills from meter readings alone, for the iPhone Shortcut.
//
//   POST { "text": "Saranya 15918, Maadi 2805", "confirm": false, "date": "2026-12-27" }
//   or   { "readings": { "Sudhaagar": "9156" }, ... }
//
// Without `confirm: true` nothing is saved: the reply's `message` is what to show the user.
// For Mani Saranya house, give what the common meter shows. `date` defaults to today in India.
// Mistakes in the readings come back as 200 with ok: false, so the Shortcut can show `message`
// the same way it shows a bill.

const reply = (statusCode: number, body: unknown) => ({ statusCode, body: JSON.stringify(body) });

export const handler: Handler = async (event) => {
  const denied = checkAppKey(event.headers);
  if (denied) return denied;
  if (event.httpMethod !== "POST") return reply(405, { ok: false, message: "Method not allowed" });

  let input: { text?: unknown; readings?: Record<string, unknown>; date?: string; confirm?: unknown };
  try {
    input = JSON.parse(event.body || "{}");
  } catch {
    return reply(400, { ok: false, message: "The request is not valid JSON." });
  }

  const date = input.date || todayInIndia();
  if (!ISO_DATE.test(date)) return reply(400, { ok: false, message: "The date must look like 2026-12-27." });

  if (typeof input.text === "string") {
    const spoken = parseSpokenReadings(input.text);
    if ("error" in spoken) return reply(200, { ok: false, message: spoken.error });
    input.readings = spoken.readings;
  }

  // Only a real `true` (or the text Shortcuts may send for it) saves.
  const confirm = input.confirm === true || input.confirm === "true";
  const { failed, ...result } = await makeBills({ readings: input.readings ?? {}, date, confirm });
  return reply(failed ? 500 : 200, result);
};
