import type { Handler } from "@netlify/functions";
import { airtableRequest, listAll, toRecord } from "../lib/airtable.ts";
import { checkAppKey } from "../lib/auth.ts";
import { type Bill, calculateBill, monthOf, type PastReceipt, SHARED_METER, TENANTS } from "../../src/lib/billing.ts";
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

type Row = PastReceipt & {
  id: string;
  eb_charges: number;
  include_in_eb_used?: boolean;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const reply = (statusCode: number, body: unknown) => ({ statusCode, body: JSON.stringify(body) });
const rupees = (n: number) => `₹${Number(n.toFixed(2))}`;
const describe = (b: Bill) => `${b.tenant}: ${b.units} units, ${rupees(b.total)}${b.warning ? `\n⚠️ ${b.warning}` : ""}`;

// Dictation can write 9156 as "9,156" or "9 156".
const parseReading = (value: unknown) => {
  const text = String(value ?? "").replace(/[,\s]/g, "");
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
};

const save = async (fields: Record<string, unknown>, id?: string) =>
  toRecord(
    await airtableRequest(id ? `/${id}` : "", { method: id ? "PATCH" : "POST", body: JSON.stringify({ fields }) })
  );

// Same monthly rollup rows the app writes after it saves a receipt (see createReceipt in src/lib/api.ts).
const updateMonthTotals = async (month: string) => {
  const rows = (await listAll(`DATETIME_FORMAT({receipt_date},'YYYY-MM')='${month}'`)) as unknown as Row[];
  const receipts = rows.filter((r) => r.record_type === "receipt");

  const rollup = async (recordType: string, name: string, included: Row[], extra: Record<string, unknown> = {}) => {
    const units = included.reduce((sum, r) => sum + r.units_consumed, 0);
    const charges = included.reduce((sum, r) => sum + r.eb_charges, 0);
    await save(
      {
        receipt_date: `${month}-01`, tenant_name: name, record_type: recordType,
        eb_reading_last_month: 0, eb_reading_this_month: units, eb_rate_per_unit: units > 0 ? charges / units : 0,
        units_consumed: units, eb_charges: charges, rent_amount: 0, total_amount: charges,
        received_date: null, payment_mode: "aggregated", ...extra,
      },
      rows.find((r) => r.record_type === recordType)?.id
    );
  };

  await rollup("eb_bill_aggregate", "Tenant EB bill", receipts);
  // Airtable leaves an unticked checkbox out of the row, which the app also reads as "included".
  const used = receipts.filter((r) => r.include_in_eb_used !== false);
  await rollup("eb_used_aggregate", "Tenant EB Used", used, { receipts_count: used.length });
};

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

  const date = input.date || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  if (!ISO_DATE.test(date)) return reply(400, { ok: false, message: "The date must look like 2026-12-27." });

  if (typeof input.text === "string") {
    const spoken = parseSpokenReadings(input.text);
    if ("error" in spoken) return reply(200, { ok: false, message: spoken.error });
    input.readings = spoken.readings;
  }
  const given = Object.entries(input.readings ?? {});
  if (given.length === 0) return reply(200, { ok: false, message: "No reading was given." });
  const unknown = given.find(([name]) => !TENANTS.some((t) => t.name === name));
  if (unknown) return reply(200, { ok: false, message: `There is no tenant called "${unknown[0]}".` });

  const saved: string[] = [];
  try {
    const receipts = (await listAll("{record_type}='receipt'")) as unknown as Row[];
    const readings = new Map(given.map(([name, value]) => [name, parseReading(value)]));

    const results = [...readings].map(([tenant, reading]) =>
      calculateBill(receipts, { tenant, reading, date, subReading: readings.get(SHARED_METER.subTenant) })
    );
    // All or nothing: one bad reading saves no bills.
    const errors = results.flatMap((r) => ("error" in r ? [r.error] : []));
    if (errors.length > 0) return reply(200, { ok: false, message: errors.join("\n") });
    const bills = results.flatMap((r) => ("bill" in r ? [r.bill] : []));

    // Only a real `true` (or the text Shortcuts may send for it) saves.
    if (input.confirm !== true && input.confirm !== "true") {
      return reply(200, { ok: true, saved: false, message: `${bills.map(describe).join("\n")}\nSave?`, bills });
    }

    for (const b of bills) {
      await save({
        record_type: "receipt", tenant_name: b.tenant, receipt_date: b.date,
        eb_reading_last_month: b.lastReading, eb_reading_this_month: b.reading, eb_rate_per_unit: b.rate,
        units_consumed: b.units, eb_charges: b.ebCharges, rent_amount: b.rent, total_amount: b.total,
        received_date: null, include_in_eb_used: true,
      });
      saved.push(b.tenant);
    }
    try {
      await updateMonthTotals(monthOf(date));
    } catch (error) {
      // The bills are safe; the app recalculates "Tenant EB Used" when its EB tab is opened.
      console.error("Error updating the month's EB totals:", error);
    }
    return reply(200, { ok: true, saved: true, message: `Saved.\n${bills.map(describe).join("\n")}`, bills });
  } catch (error) {
    console.error("quick-bill failed:", error);
    const already = saved.length > 0 ? ` Already saved: ${saved.join(", ")}.` : " Nothing was saved.";
    return reply(500, { ok: false, message: `Could not reach the records.${already}` });
  }
};
