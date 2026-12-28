import { createHash } from "node:crypto";
import { airtableRequest, listAll } from "./airtable.ts";
import { rupees, todayInIndia, updateMonthTotals } from "./bills.ts";
import { ebRoundKeyFor } from "../../src/lib/ebRounds.ts";
import { monthOf, SHARED_METER, TENANTS } from "../../src/lib/billing.ts";

// One general way to correct or add any record, so an unusual request never needs new code.
// It works in two steps: a preview with before and after, then a save that must carry the
// preview's `check`. The check stops matching if the record or the change is different by then.
// Every save first writes what the record looked like to a "change_log" row.

export const CHANGEABLE = ["receipt", "advance", "note", "eb_bill_paid", "eb_meter_reading", "eb_collection", "balance_due"] as const;
type RecordType = (typeof CHANGEABLE)[number];

// The names Claude uses, and the Airtable field behind each.
const FIELD = {
  tenant: "tenant_name", date: "receipt_date", last_reading: "eb_reading_last_month", reading: "eb_reading_this_month",
  units: "units_consumed", rate: "eb_rate_per_unit", eb: "eb_charges", rent: "rent_amount", total: "total_amount",
  paid_on: "received_date", how: "payment_mode", note: "receipt_no", main_meter: "consumer_number",
} as const;
type Name = keyof typeof FIELD;
export type Values = Partial<Record<Name, string | number | null>>;
export type Change = { id?: string; type?: RecordType; set: Values };
type Fields = Record<string, unknown>;
type Row = Fields & { id: string; record_type: string; receipt_date: string; tenant_name?: string };

const NAMES = Object.keys(FIELD) as Name[];
const read = (row: Fields): Values => Object.fromEntries(NAMES.map((n) => [n, (row[FIELD[n]] ?? null) as string | number | null]));
const toFields = (values: Values): Fields =>
  Object.fromEntries((Object.keys(values) as Name[]).map((n) => [FIELD[n], values[n]]));
const num = (v: unknown) => Number(v ?? 0);
const money = (n: number) => Math.round(n * 100) / 100;

// On a tenant's bill, a changed reading, rate or rent carries through to the sums, unless the
// owner gave that figure too.
const carryThrough = (before: Values, set: Values): Values => {
  const next = { ...before, ...set };
  const has = (...names: Name[]) => names.some((n) => n in set);
  if (has("reading", "last_reading") && !has("units")) {
    const byHand = num(before.units) - (num(before.reading) - num(before.last_reading)); // units added or taken off earlier
    next.units = money(num(next.reading) - num(next.last_reading) + byHand);
  }
  if (has("reading", "last_reading", "units", "rate") && !has("eb")) next.eb = money(num(next.units) * num(next.rate));
  if (has("reading", "last_reading", "units", "rate", "eb", "rent") && !has("total")) {
    const extra = num(before.total) - num(before.rent) - num(before.eb); // e.g. a discount given earlier
    next.total = money(num(next.rent) + num(next.eb) + extra);
  }
  return next;
};

const plan = async ({ id, type, set }: Change) => {
  if (Boolean(id) === Boolean(type)) return { error: "Give the id of a record to correct it, or a type to add a new one. Not both." };
  if (Object.keys(set).length === 0) return { error: "Nothing to change was given." };

  const all = (await listAll(`OR(${CHANGEABLE.map((t) => `{record_type}='${t}'`).join(",")})`)) as unknown as Row[];
  const row = id ? all.find((r) => r.id === id) : undefined;
  if (id && !row) return { error: "There is no such record. Find it again with find_records." };

  const recordType = row?.record_type ?? type!;
  const isBill = recordType === "receipt";
  if (!row && !set.date) return { error: "A new record needs a date." };
  if (!row && recordType !== "note" && recordType !== "eb_meter_reading" && !set.tenant && !set.main_meter) {
    return { error: "A new record needs a tenant or a main meter." };
  }

  const before = read(row ?? {});
  const after = isBill ? carryThrough(before, set) : { ...before, ...set };
  const isCollection = recordType === "eb_collection";
  if (isCollection) {
    // The app finds a collection by its round, so it is dated the 1st of the round's bill month.
    after.date = `${ebRoundKeyFor(String(after.date))}-01`;
    if (!num(after.total)) return { error: "How much was collected? Give it as total." };
    after.eb = after.total;
    if (!after.paid_on) after.how = null; // not received yet, so there is no way it was paid
  }
  if (recordType === "balance_due") {
    if (!row && !num(after.total)) return { error: "How much is still owed? Give it as total." };
    if (!after.paid_on) after.how = null;
  }
  const negative = NAMES.find((n) => typeof after[n] === "number" && (after[n] as number) < 0);
  if (negative) return { error: `${negative} would become ${after[negative]}, which is less than zero.` };
  const changed = NAMES.filter((n) => after[n] !== before[n]);
  if (changed.length === 0) return { error: "The record already says that. Nothing to change." };

  const warnings: string[] = [];
  if (isBill) {
    const bills = all.filter((r) => r.record_type === "receipt" && r.id !== id);
    const own = bills.filter((r) => r.tenant_name === after.tenant).sort((a, b) => a.receipt_date.localeCompare(b.receipt_date));
    const sameMonth = own.find((r) => monthOf(r.receipt_date) === monthOf(String(after.date)));
    if (sameMonth) warnings.push(`${after.tenant} already has another bill that month, dated ${sameMonth.receipt_date}.`);
    const later = own.find((r) => r.receipt_date > String(after.date));
    if (later && changed.includes("reading")) {
      warnings.push(`The next bill (${later.receipt_date}) started from ${later.eb_reading_last_month}. It does not change by itself.`);
    }
    if (after.tenant === SHARED_METER.subTenant && changed.includes("reading")) {
      warnings.push(`${SHARED_METER.tenant}'s bill for that month was worked out from this reading. It does not change by itself.`);
    }
    if (Math.abs(num(after.rent) + num(after.eb) - num(after.total)) > 0.01) {
      warnings.push(`Rent ${rupees(num(after.rent))} and EB ${rupees(num(after.eb))} do not add up to the total ${rupees(num(after.total))}.`);
    }
  }

  if (isCollection) {
    const round = monthOf(String(after.date));
    warnings.push(`This counts towards the EB round billed in ${round}. For another round, give a date in that round.`);
    if (!after.paid_on) warnings.push("There is no paid_on date, so the app shows this money as not received yet.");
    const same = all.find((r) => r.record_type === "eb_collection" && r.id !== id && r.tenant_name === after.tenant && monthOf(r.receipt_date) === round);
    if (same) {
      warnings.push(`${after.tenant} already has ${rupees(num(same.total_amount))} recorded for this round, received ${same.received_date ?? "on an unknown date"}. Ask whether this is the same money.`);
    }
  }
  if (recordType === "balance_due" && !after.paid_on) {
    const same = all.find((r) => r.record_type === "balance_due" && r.id !== id && r.tenant_name === after.tenant && !r.received_date);
    if (same) warnings.push(`${after.tenant} already has ${rupees(num(same.total_amount))} still to pay for ${monthOf(same.receipt_date)}. Ask whether this is the same money.`);
    const bill = all.find((r) => r.record_type === "receipt" && r.tenant_name === after.tenant && monthOf(r.receipt_date) === monthOf(String(after.date)));
    if (!bill) warnings.push(`${after.tenant} has no bill in ${monthOf(String(after.date))}. Use the date of the bill that was paid short.`);
    else if (!bill.received_date || bill.received_date === "1970-01-01") warnings.push("That bill is not marked paid, so its whole amount already counts as owed. Mark the bill paid too, or this is counted twice.");
  }
  if ((isBill || isCollection || recordType === "balance_due") && !TENANTS.some((t) => t.name === after.tenant)) {
    warnings.push(`"${after.tenant}" is not one of the current tenants: ${TENANTS.map((t) => t.name).join(", ")}.`);
  }

  const pick = (values: Values) => Object.fromEntries(changed.map((n) => [n, values[n]])) as Values;
  const check = createHash("sha256").update(JSON.stringify([id ?? recordType, before, after])).digest("hex").slice(0, 10);
  return { recordType, isBill, before, after, warnings, check, from: pick(before), to: pick(after) };
};

const shown = (p: Exclude<Awaited<ReturnType<typeof plan>>, { error: string }>) => ({
  record: { type: p.recordType, tenant: p.before.tenant ?? p.after.tenant, date: p.before.date ?? p.after.date },
  before: p.from, after: p.to, warnings: p.warnings,
});

export const previewChange = async (change: Change) => {
  const p = await plan(change);
  if ("error" in p) return { ok: false, message: p.error };
  return { ok: true, saved: false, is_new: !change.id, ...shown(p), check: p.check };
};

export const saveChange = async (change: Change, check: string) => {
  const p = await plan(change);
  if ("error" in p) return { ok: false, message: p.error };
  if (p.check !== check) return { ok: false, message: "This is not the change that was previewed, or the record changed since. Nothing was saved. Preview it again." };

  const write = (path: string, method: string, fields: Fields) =>
    airtableRequest(path, { method, body: JSON.stringify({ fields, typecast: true }) });
  const zero = Object.fromEntries((["last_reading", "reading", "units", "rate", "eb", "rent", "total"] as Name[]).map((n) => [FIELD[n], 0]));

  // The log comes first: if it can't be written, nothing is changed.
  await write("", "POST", {
    ...zero, record_type: "change_log", receipt_date: todayInIndia(), tenant_name: String(p.after.tenant ?? p.before.tenant ?? "Everyone"),
    include_in_eb_used: false,
    receipt_no: JSON.stringify({ id: change.id ?? "new", type: p.recordType, record_date: p.before.date ?? p.after.date, before: p.from, after: p.to }),
  });
  if (change.id) {
    await write(`/${change.id}`, "PATCH", toFields(p.to));
  } else {
    const given = Object.fromEntries(Object.entries(p.to).filter(([, v]) => v !== null));
    await write("", "POST", { ...zero, ...toFields(given), record_type: p.recordType, include_in_eb_used: p.isBill });
  }

  const warnings = [...p.warnings];
  if (p.isBill && ["date", "units", "eb"].some((n) => n in p.to)) {
    try {
      const months = new Set([p.before.date, p.after.date].filter(Boolean).map((d) => monthOf(String(d))));
      for (const month of months) await updateMonthTotals(month);
    } catch (error) {
      console.error("Error updating the month's EB totals:", error);
      warnings.push("The change is saved, but the month's EB totals were not refreshed. Open the EB tab in the app to check.");
    }
  }
  return { ok: true, saved: true, ...shown(p), warnings };
};
