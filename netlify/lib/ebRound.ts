import { createHash } from "node:crypto";
import { airtableRequest, listAll } from "./airtable.ts";
import { rupees } from "./bills.ts";
import { monthOf } from "../../src/lib/billing.ts";
import { EB_CONSUMER_NUMBERS, ebReadingOnBill, meterReadingFields, meterReadingsFrom, newEbBillFields, type ReconciliationInput } from "../../src/lib/ebRounds.ts";

// Records a whole EB round from Claude: the bills of the main meters and the owner's own readings
// of them. Saves the same rows as the app's EB Round form, all in one go. Works like changes.ts:
// a preview, then a save that must carry the preview's `check`.

export interface EbRoundInput {
  bills?: { meter: string; amount: number; units?: number; eb_reading?: number }[];
  bill_date?: string; // EB's reading date on the bill; its month decides the round
  paid_on?: string;
  my_readings?: { meter: string; reading: number }[];
  my_readings_date?: string;
}

// "3185" is enough to name a meter.
const findMeter = (said: string) => {
  const digits = said.replace(/\D/g, "");
  const hits = digits.length >= 3 ? EB_CONSUMER_NUMBERS.filter((n) => n.endsWith(digits)) : [];
  return hits.length === 1 ? hits[0] : null;
};

type Fields = Record<string, unknown>;

const plan = async (input: EbRoundInput) => {
  const { bills = [], my_readings = [], bill_date, paid_on, my_readings_date } = input;
  const problems: string[] = [];
  const warnings: string[] = [];
  const rows = (await listAll("OR({record_type}='eb_bill_paid',{record_type}='eb_meter_reading')")) as unknown as (ReconciliationInput & { id: string })[];
  const fields: Fields[] = [];

  const named = <T extends { meter: string }>(list: T[], what: string) => {
    const seen = new Set<string>();
    return list.flatMap((x) => {
      const meter = findMeter(x.meter);
      if (!meter) problems.push(`There is no main meter "${x.meter}". The meters are ${EB_CONSUMER_NUMBERS.join(", ")}.`);
      else if (seen.has(meter)) problems.push(`${what} for ${meter} was given twice.`);
      if (!meter || seen.has(meter)) return [];
      seen.add(meter);
      return [{ ...x, meter }];
    });
  };

  if (bills.length === 0 && my_readings.length === 0) problems.push("Give at least one EB bill or one of the owner's own readings.");
  if (bills.length > 0 && !bill_date) problems.push("What is EB's reading date on the bill?");
  if (bills.length > 0 && !paid_on) problems.push("On which date was the EB bill paid? It is recorded once it is paid.");
  if (my_readings.length > 0 && !my_readings_date) problems.push("On which date did the owner read the main meters?");
  if (bills.length > 0 && bill_date && Number(bill_date.slice(5, 7)) % 2 === 0) {
    problems.push(`EB bills come in odd months, but ${bill_date} is in an even month. Check the reading date on the bill.`);
  }
  if (bill_date && paid_on && paid_on < bill_date) warnings.push(`The payment date ${paid_on} is before EB's reading date ${bill_date}.`);

  const mine = meterReadingsFrom(rows);
  const readings = named(my_readings, "A reading").flatMap(({ meter, reading }) => {
    if (!my_readings_date) return [];
    const own = mine.filter((r) => r.consumerNumber === meter);
    const same = own.find((r) => monthOf(r.date) === monthOf(my_readings_date));
    if (same) {
      problems.push(`${meter} already has the owner's reading ${same.reading} for that month, dated ${same.date}. To correct it, use preview_change with id ${same.id}.`);
      return [];
    }
    const previous = own.filter((r) => r.date < my_readings_date).pop() ?? null;
    if (previous && reading < previous.reading) problems.push(`${meter}: ${reading} is lower than the last reading, ${previous.reading} on ${previous.date}.`);
    fields.push(meterReadingFields({ consumerNumber: meter, existing: null, date: my_readings_date, reading, previousReading: previous?.reading ?? null }, reading));
    return [{ main_meter: meter, reading, previous: previous?.reading ?? null, units_since: previous && reading - previous.reading }];
  });

  const shownBills = named(bills, "A bill").flatMap(({ meter, amount, units: said, eb_reading }) => {
    if (!bill_date || !paid_on) return [];
    const past = rows.filter((r) => r.record_type === "eb_bill_paid" && r.consumer_number === meter).sort((a, b) => a.receipt_date.localeCompare(b.receipt_date));
    const same = past.find((r) => monthOf(r.receipt_date) === monthOf(bill_date));
    if (same) {
      problems.push(`${meter} already has a bill for that round: ${same.units_consumed} units, ${rupees(same.total_amount)}. To correct it, use preview_change with id ${same.id}.`);
      return [];
    }
    const before = past.filter((r) => r.receipt_date < bill_date).pop();
    const last = before ? ebReadingOnBill(before) : null;
    const units = said ?? (eb_reading !== undefined && last !== null ? eb_reading - last : undefined);
    if (units === undefined) {
      problems.push(`${meter}: how many units does the bill say?`);
      return [];
    }
    if (units < 0) {
      problems.push(`${meter}: EB's reading ${eb_reading} is lower than the one before it, ${last}.`);
      return [];
    }
    if (eb_reading !== undefined && eb_reading <= units) {
      problems.push(`${meter}: EB's reading must be the number on the meter, larger than the units.`);
      return [];
    }
    if (eb_reading !== undefined && last !== null && last + units !== eb_reading) {
      warnings.push(`${meter}: EB's last reading was ${last}. With ${units} units it should now be ${last + units}, but ${eb_reading} was given. One of the two was probably misheard.`);
    }
    if (eb_reading === undefined) warnings.push(`${meter}: without EB's reading, the app cannot estimate what comes back in the next round.`);
    const own = [...mine.filter((r) => r.consumerNumber === meter), ...readings.filter((r) => r.main_meter === meter).map((r) => ({ reading: r.reading, date: my_readings_date! }))]
      .filter((r) => monthOf(r.date) === monthOf(bill_date) && r.date <= bill_date).pop();
    if (eb_reading !== undefined && own && eb_reading < own.reading) {
      warnings.push(`${meter}: EB's reading ${eb_reading} is lower than the owner's own reading ${own.reading} on ${own.date}.`);
    }
    fields.push(newEbBillFields({ consumerNumber: meter, recordedDate: bill_date, paidDate: paid_on, unitsConsumed: units, amount, ebReading: eb_reading ?? null }));
    return [{ main_meter: meter, units, amount, eb_reading: eb_reading ?? null, eb_reading_before: last }];
  });

  const saidOrSaved = (type: string, month: string | undefined, given: { main_meter: string }[]) =>
    EB_CONSUMER_NUMBERS.filter((n) => !given.some((g) => g.main_meter === n) && !rows.some((r) => r.record_type === type && r.consumer_number === n && monthOf(r.receipt_date) === month));
  const stillMissing = {
    ...(bills.length > 0 ? { bills: saidOrSaved("eb_bill_paid", bill_date && monthOf(bill_date), shownBills) } : {}),
    ...(my_readings.length > 0 ? { my_readings: saidOrSaved("eb_meter_reading", my_readings_date && monthOf(my_readings_date), readings) } : {}),
  };

  return {
    problems, fields,
    shown: {
      ...(shownBills.length > 0 ? { round: monthOf(bill_date!), bill_date, paid_on, bills: shownBills, total_paid_to_eb: Math.round(shownBills.reduce((s, b) => s + b.amount, 0) * 100) / 100 } : {}),
      ...(readings.length > 0 ? { my_readings_date, my_readings: readings } : {}),
      still_missing: stillMissing, warnings,
    },
    check: createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 10),
  };
};

export const previewEbRound = async (input: EbRoundInput) => {
  const p = await plan(input);
  if (p.problems.length > 0) return { ok: false as const, message: p.problems.join("\n") };
  return { ok: true as const, saved: false, ...p.shown, check: p.check, fields: p.fields };
};

export const saveEbRound = async (input: EbRoundInput, check: string) => {
  const p = await plan(input);
  if (p.problems.length > 0) return { ok: false as const, message: `Nothing was saved.\n${p.problems.join("\n")}` };
  if (p.check !== check) return { ok: false as const, message: "This is not what was previewed, or the records changed since. Nothing was saved. Preview it again." };
  // One request for all rows, so a round is never half saved. (Airtable takes up to 10 at a time; this is 6 at most.)
  await airtableRequest("", { method: "POST", body: JSON.stringify({ records: p.fields.map((fields) => ({ fields })) }) });
  return { ok: true as const, saved: true, ...p.shown };
};
