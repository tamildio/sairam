import { OWED_TYPES, whoOwes } from "./outstanding";
import {
  listAllReceipts,
  listReceipts,
  getReceiptById,
  insertReceipt,
  patchReceipt,
  removeReceipt,
  ReceiptData,
  ReceiptRecord,
} from "./airtable";
import { ebReadingOnBill, meterReadingsFrom, prevMonthKeyOf } from "./ebRounds";
import type { EbCollection, EbMeterReading, EbRoundBill, ReconciliationInput } from "./ebRounds";
export * from "./ebRounds";

const isRealReceipt = (r: Pick<ReceiptRecord, "record_type">) => r.record_type === "receipt";

const monthRange = (receiptDate: string) => {
  const date = new Date(receiptDate);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const lastDay = new Date(year, month, 0).getDate();
  return {
    year,
    month,
    startDate: `${year}-${month.toString().padStart(2, "0")}-01`,
    endDate: `${year}-${month.toString().padStart(2, "0")}-${lastDay.toString().padStart(2, "0")}`,
  };
};

const inMonth = (receipt: Pick<ReceiptRecord, "receipt_date">, startDate: string, endDate: string) =>
  receipt.receipt_date >= startDate && receipt.receipt_date <= endDate;

// Only that calendar month's rows are needed to recompute its aggregates.
const listMonth = (receiptDate: string) => {
  const { startDate, endDate } = monthRange(receiptDate);
  return listReceipts({ since: startDate, until: endDate });
};

// First day (YYYY-MM-DD) of the month `monthsBack` months before the current one.
export const monthsAgoStart = (monthsBack: number) => {
  const d = new Date();
  const start = new Date(d.getFullYear(), d.getMonth() - monthsBack, 1);
  return `${start.getFullYear()}-${(start.getMonth() + 1).toString().padStart(2, "0")}-01`;
};

const includedInEbUsed = (receipt: Pick<ReceiptRecord, "include_in_eb_used">) => receipt.include_in_eb_used !== false;

export const fetchReceipts = async (limit?: number, tenant_name?: string) => {
  // Advances, notes and the change log share the table but aren't bills.
  let receipts = (await listAllReceipts()).filter((r) => !["advance", "balance_due", "note", "change_log", "feature_request"].includes(r.record_type));

  if (tenant_name) {
    receipts = receipts.filter((r) => r.tenant_name === tenant_name);
  }

  receipts.sort((a, b) => b.receipt_date.localeCompare(a.receipt_date));

  return limit ? receipts.slice(0, limit) : receipts;
};

// How many calendar months of tenant receipts are loaded by default (current + previous).
export const RECENT_RECEIPT_MONTHS = 2;

// Tenant receipts from the current calendar month and the `months - 1` before it.
export const fetchRecentTenantReceipts = async (months: number) => {
  const receipts = await listReceipts({ types: ["receipt"], since: monthsAgoStart(months - 1) });
  return receipts.sort((a, b) => b.receipt_date.localeCompare(a.receipt_date));
};

// Everything tenants still have to pay, however old.
export const fetchOutstanding = async () => whoOwes(await listReceipts({ types: [...OWED_TYPES], unpaid: true }));

// The tenant's most recent receipt (for pre-filling "last month's reading").
// Reads the same recent-receipts window the Receipts tab loads, so one request covers every
// tenant and switching tenants costs no further calls. Only a tenant with no receipt in that
// window falls back to a 1-row lookup.
export const fetchLatestTenantReceipt = async (tenant_name: string) => {
  const recent = await fetchRecentTenantReceipts(RECENT_RECEIPT_MONTHS);
  const hit = recent.find((r) => r.tenant_name === tenant_name);
  if (hit) return hit;

  const [latest] = await listReceipts({ types: ["receipt"], tenant: tenant_name, latest: 1 });
  return latest ?? null;
};

// One receipt by its id, for opening one that is older than the loaded months. Null if it is gone.
export const fetchReceiptById = (id: string) => getReceiptById(id).catch(() => null);

// Everything the EB tab needs (tenant receipts, EB payments, monthly aggregates) for the
// current calendar month and the `months - 1` before it.
export const fetchRecentEbRecords = async (months: number) => {
  const records = await listReceipts({ since: monthsAgoStart(months - 1) });

  // Backfill any month that has tenant receipts but no Tenant EB Used record yet.
  // Only the months inside this window are looked at.
  try {
    await ensureTenantEbUsedRecords(records);
  } catch (ensureError) {
    console.error("Error ensuring Tenant EB Used records:", ensureError);
    // Don't throw - fetching succeeded, ensuring records is secondary
  }

  return records.sort((a, b) => b.receipt_date.localeCompare(a.receipt_date));
};

// Fields that feed the monthly Tenant EB bill / Tenant EB Used totals.
const AGGREGATED_FIELDS: (keyof ReceiptData)[] = ["receipt_date", "units_consumed", "eb_charges", "include_in_eb_used"];

export const createReceipt = async (receipt: ReceiptData) => {
  const data = await insertReceipt({ record_type: "receipt", ...receipt });

  // EB bill payments (and other non-tenant rows) don't affect the monthly tenant totals.
  if (!isRealReceipt({ record_type: receipt.record_type ?? "receipt" })) {
    return data;
  }

  // One fresh read (reflecting the new receipt) shared by both aggregate updates,
  // instead of each one re-fetching the whole table independently.
  try {
    const allReceipts = await listMonth(receipt.receipt_date);
    await createOrUpdateTenantEbBill(receipt.receipt_date, allReceipts);
    await createOrUpdateTenantEbUsed(receipt.receipt_date, allReceipts);
  } catch (aggregationError) {
    console.error("Error auto-updating EB aggregates:", aggregationError);
  }

  return data;
};

export const updateReceipt = async (id: string, updates: Partial<ReceiptData>) => {
  const data = await patchReceipt(id, updates);

  // e.g. recording a payment date/mode doesn't change any monthly total - skip the read.
  if (!AGGREGATED_FIELDS.some((field) => field in updates)) {
    return data;
  }

  try {
    const allReceipts = await listMonth(data.receipt_date);
    await createOrUpdateTenantEbBill(data.receipt_date, allReceipts);
    await createOrUpdateTenantEbUsed(data.receipt_date, allReceipts);
  } catch (aggregationError) {
    console.error("Error auto-updating EB aggregates:", aggregationError);
  }

  return data;
};

// Corrects a recorded EB bill payment. EB bills don't feed the tenant monthly totals,
// so unlike updateReceipt this skips recalculating them.
export const updateEbBill = async (
  id: string,
  bill: { recordedDate: string; paidDate: string; unitsConsumed: number; amount: number; ebReading: number | null }
) =>
  patchReceipt(id, {
    receipt_date: bill.recordedDate,
    received_date: bill.paidDate,
    units_consumed: bill.unitsConsumed,
    eb_rate_per_unit: bill.unitsConsumed > 0 ? bill.amount / bill.unitsConsumed : 0,
    eb_charges: bill.amount,
    total_amount: bill.amount,
    // Same storage as when the bill was recorded: EB's reading and the one before it, or 0 / units.
    eb_reading_last_month: bill.ebReading !== null ? bill.ebReading - bill.unitsConsumed : 0,
    eb_reading_this_month: bill.ebReading !== null ? bill.ebReading : bill.unitsConsumed,
  });

export const deleteReceipt = async (id: string) => {
  const receiptToDelete = await getReceiptById(id);
  if (!receiptToDelete) {
    throw new Error("Receipt not found");
  }

  const { receipt_date: receiptDate } = receiptToDelete;

  await removeReceipt(id);

  // Recalculate Tenant EB Used for the month, unless the deleted receipt was itself an aggregate/system record
  if (isRealReceipt(receiptToDelete)) {
    try {
      const allReceipts = await listMonth(receiptDate);
      await createOrUpdateTenantEbUsed(receiptDate, allReceipts);
    } catch (recalcError) {
      console.error("Error recalculating Tenant EB Used after deletion:", recalcError);
    }
  }

  return { success: true };
};

export const createOrUpdateTenantEbBill = async (receiptDate: string, allReceipts: ReceiptRecord[]) => {
  const { year, month, startDate, endDate } = monthRange(receiptDate);

  const tenantReceipts = allReceipts.filter((r) => isRealReceipt(r) && inMonth(r, startDate, endDate));

  if (tenantReceipts.length === 0) {
    return null;
  }

  const totalUnitsConsumed = tenantReceipts.reduce((sum, r) => sum + r.units_consumed, 0);
  const totalEbCharges = tenantReceipts.reduce((sum, r) => sum + r.eb_charges, 0);
  const averageRatePerUnit = totalUnitsConsumed > 0 ? totalEbCharges / totalUnitsConsumed : 0;

  const existing = allReceipts.find(
    (r) => r.record_type === "eb_bill_aggregate" && inMonth(r, startDate, endDate)
  );

  // Skip the write entirely if nothing actually changed since the last calculation.
  if (
    existing &&
    existing.units_consumed === totalUnitsConsumed &&
    existing.eb_charges === totalEbCharges
  ) {
    return existing;
  }

  const tenantEbBillData: Partial<ReceiptData> = {
    receipt_date: `${year}-${month.toString().padStart(2, "0")}-01`,
    tenant_name: "Tenant EB bill",
    record_type: "eb_bill_aggregate",
    eb_reading_last_month: 0,
    eb_reading_this_month: totalUnitsConsumed,
    eb_rate_per_unit: averageRatePerUnit,
    units_consumed: totalUnitsConsumed,
    eb_charges: totalEbCharges,
    rent_amount: 0,
    total_amount: totalEbCharges,
    received_date: null,
    payment_mode: "aggregated",
  };

  return existing ? patchReceipt(existing.id, tenantEbBillData) : insertReceipt(tenantEbBillData);
};

export const createOrUpdateTenantEbUsed = async (receiptDate: string, allReceipts: ReceiptRecord[]) => {
  const { year, month, startDate, endDate } = monthRange(receiptDate);

  const tenantReceipts = allReceipts.filter(
    (r) => isRealReceipt(r) && inMonth(r, startDate, endDate) && includedInEbUsed(r)
  );

  const existingTenantEbUsedRecords = allReceipts.filter(
    (r) => r.record_type === "eb_used_aggregate" && inMonth(r, startDate, endDate)
  );

  if (tenantReceipts.length === 0) {
    // No tenant receipts left for this month - remove any stale Tenant EB Used record(s)
    for (const record of existingTenantEbUsedRecords) {
      try {
        await removeReceipt(record.id);
      } catch (deleteError) {
        console.error("Error deleting Tenant EB Used record:", deleteError);
      }
    }
    return null;
  }

  const totalUnitsConsumed = tenantReceipts.reduce((sum, r) => sum + r.units_consumed, 0);
  const totalEbCharges = tenantReceipts.reduce((sum, r) => sum + r.eb_charges, 0);
  const averageRatePerUnit = totalUnitsConsumed > 0 ? totalEbCharges / totalUnitsConsumed : 0;

  const [existingTenantEbUsed, ...duplicates] = existingTenantEbUsedRecords;

  for (const duplicate of duplicates) {
    try {
      await removeReceipt(duplicate.id);
    } catch (deleteError) {
      console.error("Error deleting duplicate Tenant EB Used record:", deleteError);
    }
  }

  // Skip the write entirely if nothing actually changed since the last calculation.
  if (
    existingTenantEbUsed &&
    duplicates.length === 0 &&
    existingTenantEbUsed.units_consumed === totalUnitsConsumed &&
    existingTenantEbUsed.eb_charges === totalEbCharges &&
    existingTenantEbUsed.receipts_count === tenantReceipts.length
  ) {
    return existingTenantEbUsed;
  }

  const tenantEbUsedData: Partial<ReceiptData> = {
    receipt_date: `${year}-${month.toString().padStart(2, "0")}-01`,
    tenant_name: "Tenant EB Used",
    record_type: "eb_used_aggregate",
    eb_reading_last_month: 0,
    eb_reading_this_month: totalUnitsConsumed,
    eb_rate_per_unit: averageRatePerUnit,
    units_consumed: totalUnitsConsumed,
    eb_charges: totalEbCharges,
    rent_amount: 0,
    total_amount: totalEbCharges,
    received_date: null,
    payment_mode: "aggregated",
    receipts_count: tenantReceipts.length,
  };

  return existingTenantEbUsed
    ? patchReceipt(existingTenantEbUsed.id, tenantEbUsedData)
    : insertReceipt(tenantEbUsedData);
};

// Ensures every month that has tenant receipts also has a Tenant EB Used record.
// Reuses the given snapshot for every month checked instead of re-reading per month.
export const ensureTenantEbUsedRecords = async (allReceipts: ReceiptRecord[]) => {
  const includedReceipts = allReceipts.filter((r) => isRealReceipt(r) && includedInEbUsed(r));

  if (includedReceipts.length === 0) {
    return [];
  }

  const monthsMap = new Map<string, string>();
  includedReceipts.forEach((receipt) => {
    const date = new Date(receipt.receipt_date);
    const monthKey = `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, "0")}`;
    if (!monthsMap.has(monthKey)) {
      monthsMap.set(monthKey, receipt.receipt_date);
    }
  });

  const results = [];
  for (const firstDateOfMonth of monthsMap.values()) {
    try {
      const result = await createOrUpdateTenantEbUsed(firstDateOfMonth, allReceipts);
      if (result) results.push(result);
    } catch (error) {
      console.error(`Error ensuring Tenant EB Used for ${firstDateOfMonth}:`, error);
    }
  }

  return results;
};

type CountableReceipt = Pick<ReceiptRecord, "record_type" | "receipt_date" | "include_in_eb_used">;

// Pure, synchronous - use this when the receipts list is already loaded (e.g. in
// component state) so no extra API call is needed.
export const countReceiptsForMonth = (allReceipts: CountableReceipt[], receiptDate: string) => {
  const { startDate, endDate } = monthRange(receiptDate);

  return allReceipts.filter(
    (r) => isRealReceipt(r) && inMonth(r, startDate, endDate) && includedInEbUsed(r)
  ).length;
};

// Convenience wrapper for callers that don't already have the receipts list loaded.
export const getReceiptsCountForMonth = async (receiptDate: string) => {
  const allReceipts = await listAllReceipts();
  return countReceiptsForMonth(allReceipts, receiptDate);
};

export const createEbCollection = (c: Omit<EbCollection, "id">) =>
  insertReceipt({
    receipt_date: `${c.roundKey}-01`,
    tenant_name: c.tenantName,
    record_type: "eb_collection",
    eb_reading_last_month: 0,
    eb_reading_this_month: 0,
    units_consumed: 0,
    eb_rate_per_unit: 0,
    eb_charges: c.amount,
    rent_amount: 0,
    total_amount: c.amount,
    received_date: c.collectedDate,
    payment_mode: c.method,
    include_in_eb_used: false,
    receipt_no: c.note,
  });

// The advance (deposit) a tenant paid when moving in. Stored as an "advance" row:
// receipt_date is when it was paid, payment_mode is how, and receipt_no holds the optional note.
export interface Advance {
  id: string;
  tenantName: string;
  amount: number;
  date: string; // YYYY-MM-DD
  method: string | null;
  note: string | null;
}

export const fetchAdvances = async (): Promise<Advance[]> =>
  (await listReceipts({ types: ["advance"] }))
    .map((r) => ({
      id: r.id,
      tenantName: r.tenant_name,
      amount: r.total_amount,
      date: r.receipt_date,
      method: r.payment_mode ?? null,
      note: r.receipt_no ?? null,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));

export const createAdvance = (a: Omit<Advance, "id">) =>
  insertReceipt({
    receipt_date: a.date,
    tenant_name: a.tenantName,
    record_type: "advance",
    eb_reading_last_month: 0,
    eb_reading_this_month: 0,
    units_consumed: 0,
    eb_rate_per_unit: 0,
    eb_charges: 0,
    rent_amount: 0,
    total_amount: a.amount,
    payment_mode: a.method,
    include_in_eb_used: false,
    receipt_no: a.note,
  });

// ---- Your monthly meter readings ------------------------------------------

export interface MeterLogCell {
  reading: EbMeterReading;
  usedSincePrevious: number | null; // units since your previous reading of this meter
}

export interface MeterLogRow {
  monthKey: string; // YYYY-MM
  date: string; // date of the month's latest reading
  cells: Record<string, MeterLogCell | null>; // by consumer number
  tenantUnits: number | null; // units charged to tenants that month, for comparison
}

// One row per month you read the meters (newest first), each meter's latest reading
// in that month, and the units used since the reading before it.
export const monthlyMeterLog = (
  records: Pick<ReceiptRecord, "id" | "record_type" | "receipt_date" | "consumer_number" | "eb_reading_this_month" | "units_consumed">[],
  consumerNumbers: string[]
): MeterLogRow[] => {
  const readings = meterReadingsFrom(records);
  const tenantUnits = new Map<string, number>();
  records
    .filter((r) => r.record_type === "eb_used_aggregate")
    .forEach((r) => tenantUnits.set(r.receipt_date.slice(0, 7), (tenantUnits.get(r.receipt_date.slice(0, 7)) ?? 0) + r.units_consumed));

  const months = Array.from(new Set(readings.map((r) => r.date.slice(0, 7)))).sort().reverse();
  return months.map((monthKey) => {
    const cells: Record<string, MeterLogCell | null> = {};
    let date = "";
    for (const n of consumerNumbers) {
      const mine = readings.filter((r) => r.consumerNumber === n);
      const inMonth = mine.filter((r) => r.date.slice(0, 7) === monthKey).pop();
      if (!inMonth) {
        cells[n] = null;
        continue;
      }
      if (inMonth.date > date) date = inMonth.date;
      const previous = mine.filter((r) => r.date < inMonth.date).pop();
      cells[n] = { reading: inMonth, usedSincePrevious: previous ? inMonth.reading - previous.reading : null };
    }
    return { monthKey, date, cells, tenantUnits: tenantUnits.get(monthKey) ?? null };
  });
};

// ---- One form for a whole EB round ----------------------------------------
// EB reads its meters every two months (bills land in odd months); you read them
// every month, so a round holds two of your readings: one in the month before the
// bill and one in the bill month.

export const ebRoundMonths = (roundKey: string) => {
  const [year, month] = roundKey.split("-").map(Number);
  return { firstKey: prevMonthKeyOf(year, month), billKey: roundKey };
};

export interface EbRoundFormMeter {
  consumerNumber: string;
  firstReading: EbMeterReading | null; // your reading in the round's first month
  billReading: EbMeterReading | null; // your reading in the bill month
  bill: EbRoundBill | null;
  lastEbReading: number | null; // EB's reading on the previous bill, to work out units
}

// Everything already saved for a round, ready to fill the form.
export const ebRoundFormData = (records: ReconciliationInput[], roundKey: string, consumerNumbers: string[]): EbRoundFormMeter[] => {
  const { firstKey, billKey } = ebRoundMonths(roundKey);
  const readings = meterReadingsFrom(records);
  const lastIn = (n: string, key: string) =>
    readings.filter((m) => m.consumerNumber === n && m.date.slice(0, 7) === key).pop() ?? null;
  const bills = records
    .filter((r) => r.record_type === "eb_bill_paid")
    .sort((a, b) => a.receipt_date.localeCompare(b.receipt_date));

  return consumerNumbers.map((n) => {
    const mine = bills.filter((b) => b.consumer_number === n);
    const bill = mine.find((b) => b.receipt_date.slice(0, 7) === billKey) ?? null;
    const previous = mine.filter((b) => b.receipt_date.slice(0, 7) < billKey).pop();
    return {
      consumerNumber: n,
      firstReading: lastIn(n, firstKey),
      billReading: lastIn(n, billKey),
      bill: bill
        ? {
            id: bill.id,
            consumerNumber: n,
            amount: bill.total_amount,
            unitsConsumed: bill.units_consumed,
            receiptNo: bill.receipt_no ?? null,
            paidDate: bill.received_date ?? null,
            recordedDate: bill.receipt_date,
            ebReading: ebReadingOnBill(bill),
          }
        : null,
      // Only the bill right before this round counts: an older reading would give wrong units.
      lastEbReading: previous ? ebReadingOnBill(previous) : null,
    };
  });
};

export interface EbReadingChange {
  consumerNumber: string;
  existing: EbMeterReading | null;
  date: string;
  reading: number | null; // null = leave empty (removes an existing reading)
  previousReading: number | null; // your reading before this one, kept on the row for reference
}

export interface EbBillChange {
  consumerNumber: string;
  existingId: string | null;
  recordedDate: string; // EB's reading date
  paidDate: string;
  unitsConsumed: number;
  amount: number;
  ebReading: number | null;
}

const meterReadingFields = (c: EbReadingChange, reading: number): Partial<ReceiptData> => ({
  receipt_date: c.date,
  tenant_name: `EB meter ${c.consumerNumber}`,
  record_type: "eb_meter_reading",
  eb_reading_last_month: c.previousReading ?? 0,
  eb_reading_this_month: reading,
  units_consumed: c.previousReading !== null ? reading - c.previousReading : 0,
  eb_rate_per_unit: 0,
  eb_charges: 0,
  rent_amount: 0,
  total_amount: 0,
  received_date: null,
  payment_mode: "meter_reading",
  include_in_eb_used: false,
  consumer_number: c.consumerNumber,
});

// Saves the whole round: your readings (added, changed or cleared) and the EB bills
// (added or changed). Bills are never removed here - "Mark unpaid" does that.
export const saveEbRound = async (readings: EbReadingChange[], bills: EbBillChange[]) => {
  let changed = 0;
  for (const c of readings) {
    if (c.reading === null) {
      if (c.existing) {
        await removeReceipt(c.existing.id);
        changed++;
      }
    } else if (c.existing) {
      if (c.existing.reading !== c.reading || c.existing.date !== c.date) {
        await patchReceipt(c.existing.id, meterReadingFields(c, c.reading));
        changed++;
      }
    } else {
      await insertReceipt(meterReadingFields(c, c.reading));
      changed++;
    }
  }
  for (const b of bills) {
    const fields = { recordedDate: b.recordedDate, paidDate: b.paidDate, unitsConsumed: b.unitsConsumed, amount: b.amount, ebReading: b.ebReading };
    if (b.existingId) {
      await updateEbBill(b.existingId, fields);
    } else {
      await insertReceipt({
        receipt_date: b.recordedDate,
        tenant_name: "EB bill paid",
        record_type: "eb_bill_paid",
        eb_reading_last_month: b.ebReading !== null ? b.ebReading - b.unitsConsumed : 0,
        eb_reading_this_month: b.ebReading !== null ? b.ebReading : b.unitsConsumed,
        units_consumed: b.unitsConsumed,
        eb_rate_per_unit: b.unitsConsumed > 0 ? b.amount / b.unitsConsumed : 0,
        eb_charges: b.amount,
        rent_amount: 0,
        total_amount: b.amount,
        received_date: b.paidDate,
        payment_mode: "manual",
        consumer_number: b.consumerNumber,
      });
    }
    changed++;
  }
  return changed;
};
