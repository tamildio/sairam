import { airtableRequest, listAll, toRecord } from "./airtable.ts";
import { type Bill, calculateBill, monthOf, type PastReceipt, SHARED_METER, TENANTS } from "../../src/lib/billing.ts";

// Previews and saves tenant bills. Shared by quick-bill (iPhone Shortcut) and mcp (Claude).

export type Row = PastReceipt & {
  id: string;
  eb_charges: number;
  include_in_eb_used?: boolean;
};

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const rupees = (n: number) => `₹${Number(n.toFixed(2))}`;
const describe = (b: Bill) => `${b.tenant}: ${b.units} units, ${rupees(b.total)}${b.adjustment ? ` (${b.adjustment > 0 ? "+" : ""}${b.adjustment} units adjusted)` : ""}${b.warning ? `\n⚠️ ${b.warning}` : ""}`;

// Dictation can write 9156 as "9,156" or "9 156".
const parseReading = (value: unknown) => {
  const text = String(value ?? "").replace(/[,\s]/g, "");
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
};

export const save = async (fields: Record<string, unknown>, id?: string) =>
  toRecord(
    await airtableRequest(id ? `/${id}` : "", { method: id ? "PATCH" : "POST", body: JSON.stringify({ fields }) })
  );

// Same monthly rollup rows the app writes after it saves a receipt (see createReceipt in src/lib/api.ts).
export const updateMonthTotals = async (month: string) => {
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

export const todayInIndia = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

export interface BillRequest {
  readings: Record<string, unknown>; // tenant -> what the meter shows
  date: string;
  confirm: boolean; // false = only show the bills
  unitAdjustments?: Record<string, number>; // tenant -> units to add (or take off, if negative)
  expectedTotal?: number; // refuse to save if the bills no longer add up to what was shown
}

// `failed` means the records couldn't be reached; a mistake in the readings is just ok: false.
export type BillReply = { ok: boolean; saved?: boolean; failed?: boolean; message: string; bills?: (Bill & { id?: string })[] }; // id once saved

export const makeBills = async ({ readings: input, date, confirm, unitAdjustments = {}, expectedTotal }: BillRequest): Promise<BillReply> => {
  const given = Object.entries(input);
  if (given.length === 0) return { ok: false, message: "No reading was given." };
  const unknown = [...Object.keys(input), ...Object.keys(unitAdjustments)].find((name) => !TENANTS.some((t) => t.name === name));
  if (unknown) return { ok: false, message: `There is no tenant called "${unknown}".` };
  const unused = Object.keys(unitAdjustments).find((name) => !(name in input));
  if (unused) return { ok: false, message: `${unused} has an adjustment but no reading.` };

  const saved: string[] = [];
  const ids: string[] = [];
  try {
    const receipts = (await listAll("{record_type}='receipt'")) as unknown as Row[];
    const readings = new Map(given.map(([name, value]) => [name, parseReading(value)]));

    const results = [...readings].map(([tenant, reading]) =>
      calculateBill(receipts, {
        tenant, reading, date, subReading: readings.get(SHARED_METER.subTenant), adjustment: unitAdjustments[tenant],
      })
    );
    // All or nothing: one bad reading saves no bills.
    const errors = results.flatMap((r) => ("error" in r ? [r.error] : []));
    if (errors.length > 0) return { ok: false, message: errors.join("\n") };
    const bills = results.flatMap((r) => ("bill" in r ? [r.bill] : []));

    if (!confirm) return { ok: true, saved: false, message: `${bills.map(describe).join("\n")}\nSave?`, bills };

    const total = bills.reduce((sum, b) => sum + b.total, 0);
    if (expectedTotal !== undefined && Math.abs(total - expectedTotal) > 0.01) {
      return { ok: false, message: `These bills add up to ${rupees(total)}, not ${rupees(expectedTotal)}. Nothing was saved. Show the preview again.` };
    }

    for (const b of bills) {
      const row = await save({
        record_type: "receipt", tenant_name: b.tenant, receipt_date: b.date,
        eb_reading_last_month: b.lastReading, eb_reading_this_month: b.reading, eb_rate_per_unit: b.rate,
        units_consumed: b.units, eb_charges: b.ebCharges, rent_amount: b.rent, total_amount: b.total,
        received_date: null, include_in_eb_used: true,
      });
      saved.push(b.tenant);
      ids.push(row.id);
    }
    try {
      await updateMonthTotals(monthOf(date));
    } catch (error) {
      // The bills are safe; the app recalculates "Tenant EB Used" when its EB tab is opened.
      console.error("Error updating the month's EB totals:", error);
    }
    return { ok: true, saved: true, message: `Saved.\n${bills.map(describe).join("\n")}`, bills: bills.map((b, i) => ({ ...b, id: ids[i] })) };
  } catch (error) {
    console.error("makeBills failed:", error);
    const already = saved.length > 0 ? ` Already saved: ${saved.join(", ")}.` : " Nothing was saved.";
    return { ok: false, failed: true, message: `Could not reach the records.${already}` };
  }
};
