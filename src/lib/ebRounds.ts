import type { ReceiptData, ReceiptRecord } from "./airtable";

// How the EB bills of a round compare with what the tenants were charged. Pure functions with no
// browser or network code, so the app and the Claude connector show the same figures.

// The 3 fixed EB service connections for the house - not user-editable.
export const EB_CONSUMER_NUMBERS = ["09270003185", "092700031893", "09270003636"];

export interface EbRoundTenantCharge {
  tenantName: string;
  unitsConsumed: number;
  amount: number;
}

export interface EbRoundMonthlyCharge {
  monthKey: string; // YYYY-MM
  amount: number;
  unitsConsumed: number;
  tenants: EbRoundTenantCharge[]; // the individual receipts that make up this month's total
}

export interface EbRoundBill {
  id: string;
  consumerNumber: string | null;
  amount: number;
  unitsConsumed: number;
  receiptNo: string | null;
  paidDate: string | null;
  recordedDate: string; // "Units Recorded Date" (YYYY-MM-DD) - decides which round the bill is in
  ebReading: number | null; // EB's meter reading printed on the bill, if it was entered
}

// Money collected from a tenant outside their regular receipts to cover a round's
// EB shortfall. Stored as an eb_collection row: receipt_date is the 1st of the round's
// bill month (so it groups with that round), received_date is when it was collected,
// payment_mode is how, and receipt_no holds the optional note.
export interface EbCollection {
  id: string;
  roundKey: string; // YYYY-MM bill month it counts towards
  tenantName: string;
  amount: number;
  collectedDate: string | null; // null = asked for, not received yet
  method: string | null;
  note: string | null;
}

export const ebCollectionsFrom = (
  records: (Pick<ReceiptRecord, "id" | "record_type" | "receipt_date" | "tenant_name" | "total_amount" | "received_date" | "receipt_no"> & {
    payment_mode?: string | null;
  })[]
): EbCollection[] =>
  records
    .filter((r) => r.record_type === "eb_collection")
    .map((r) => ({
      id: r.id,
      roundKey: r.receipt_date.slice(0, 7),
      tenantName: r.tenant_name,
      amount: r.total_amount,
      collectedDate: r.received_date && r.received_date !== "1970-01-01" ? r.received_date : null,
      method: r.payment_mode ?? null,
      note: r.receipt_no ?? null,
    }));

// Your own reading of an EB meter, taken the day you read the tenant meters.
export interface EbMeterReading {
  id: string;
  consumerNumber: string;
  date: string; // YYYY-MM-DD
  reading: number;
}

// One EB meter within a round, lined up against your own readings.
export interface EbRoundMeter {
  consumerNumber: string;
  startReading: EbMeterReading | null; // your last reading before the round's two months
  endReading: EbMeterReading | null; // your last reading in the round's billing month
  // Units between your two readings: the same dates the tenants were charged for.
  sameWindowUnits: number | null;
  ebReading: number | null;
  // Units used between your reading and EB's. Tenants pay for these next round,
  // because their meters keep counting.
  carryForwardUnits: number | null;
  carryForwardAmount: number | null; // at this bill's average rate per unit
}

export interface EbReconciliationRound {
  periodKey: string; // YYYY-MM of the billing round
  billCount: number; // how many of the EB services reported a bill this round (0 if pending)
  totalPaid: number; // sum of all EB service bills for this round
  totalCharged: number; // Tenant EB Used for the round's 2 months, plus extra collections
  variance: number; // totalPaid - totalCharged (positive = paid more than collected from tenants)
  unitsBilled: number; // units on the EB bills for this round (0 if pending)
  unitsCharged: number; // units charged to tenants across the round's months
  isPending: boolean; // true if tenants have been charged but no EB bill has arrived yet
  monthlyCharges: EbRoundMonthlyCharge[]; // tenant EB Used broken out per calendar month
  bills: EbRoundBill[]; // EB bill paid broken out per consumer number/service
  meters: EbRoundMeter[]; // only meters with at least one of your readings or EB's reading
  collections: EbCollection[]; // extra EB money collected for this round (already in totalCharged)
  extraCollected: number;
  carryForwardUnits: number; // sum over meters with both readings
  carryForwardAmount: number;
}

export type ReconciliationInput = Pick<
  ReceiptRecord,
  | "id"
  | "record_type"
  | "receipt_date"
  | "total_amount"
  | "units_consumed"
  | "consumer_number"
  | "receipt_no"
  | "received_date"
  | "tenant_name"
  | "eb_charges"
  | "include_in_eb_used"
  | "eb_reading_last_month"
  | "eb_reading_this_month"
> & { payment_mode?: string | null };

// Bills recorded with EB's reading store it as eb_reading_this_month, and EB's previous
// reading as eb_reading_last_month (bills up to May 2026 were stored this way too).
// Bills without it stored 0 / units, and a few old rows hold a stray 0 reading, so a
// reading only counts when it is larger than the one before it.
export const ebReadingOnBill = (b: Pick<ReceiptRecord, "eb_reading_last_month" | "eb_reading_this_month">) =>
  b.eb_reading_last_month > 0 && b.eb_reading_this_month > b.eb_reading_last_month ? b.eb_reading_this_month : null;

export const meterReadingsFrom = (
  records: Pick<ReceiptRecord, "id" | "record_type" | "receipt_date" | "consumer_number" | "eb_reading_this_month">[]
): EbMeterReading[] =>
  records
    .filter((r) => r.record_type === "eb_meter_reading" && r.consumer_number)
    .map((r) => ({ id: r.id, consumerNumber: r.consumer_number!, date: r.receipt_date, reading: r.eb_reading_this_month }))
    .sort((a, b) => a.date.localeCompare(b.date));

// Each meter's most recent reading of yours.
export const latestMeterReadings = (readings: EbMeterReading[]) => {
  const latest = new Map<string, EbMeterReading>();
  readings.forEach((r) => latest.set(r.consumerNumber, r)); // sorted oldest first, so the last one wins
  return latest;
};

const monthKeyOf = (dateStr: string) => {
  const d = new Date(dateStr);
  return `${d.getFullYear()}-${(d.getMonth() + 1).toString().padStart(2, "0")}`;
};

export const prevMonthKeyOf = (year: number, month: number) => {
  const prevDate = new Date(year, month - 2, 1); // month is 1-indexed, so month-2 (0-indexed) is the previous month
  return `${prevDate.getFullYear()}-${(prevDate.getMonth() + 1).toString().padStart(2, "0")}`;
};

// Reconciles what was actually paid across all EB service connections against what
// was collected from tenants over the same ~2-month billing window. EB bills across
// the different consumer numbers land in the same calendar month even when a few
// days apart, so bills are grouped by month rather than exact date.
export const computeEbReconciliation = (receipts: ReconciliationInput[]): EbReconciliationRound[] => {
  const ebBills = receipts.filter((r) => r.record_type === "eb_bill_paid");
  const ebUsed = receipts.filter((r) => r.record_type === "eb_used_aggregate");

  const usedByMonth = new Map<string, { amount: number; units: number }>();
  ebUsed.forEach((r) => {
    const key = monthKeyOf(r.receipt_date);
    const existing = usedByMonth.get(key) || { amount: 0, units: 0 };
    usedByMonth.set(key, { amount: existing.amount + r.total_amount, units: existing.units + r.units_consumed });
  });

  // The individual tenant receipts behind each month's Tenant EB Used total.
  const tenantReceiptsByMonth = new Map<string, EbRoundTenantCharge[]>();
  receipts
    .filter((r) => r.record_type === "receipt" && r.include_in_eb_used !== false)
    .forEach((r) => {
      const key = monthKeyOf(r.receipt_date);
      if (!tenantReceiptsByMonth.has(key)) tenantReceiptsByMonth.set(key, []);
      tenantReceiptsByMonth.get(key)!.push({
        tenantName: r.tenant_name,
        unitsConsumed: r.units_consumed,
        amount: r.eb_charges,
      });
    });

  const monthlyChargesFor = (...keys: string[]): EbRoundMonthlyCharge[] =>
    keys
      .filter((key) => usedByMonth.has(key))
      .map((key) => ({
        monthKey: key,
        amount: usedByMonth.get(key)!.amount,
        unitsConsumed: usedByMonth.get(key)!.units,
        tenants: tenantReceiptsByMonth.get(key) || [],
      }))
      .sort((a, b) => a.monthKey.localeCompare(b.monthKey));

  const meterReadings = meterReadingsFrom(receipts);
  const lastReadingIn = (consumerNumber: string, monthKey: string) =>
    meterReadings.filter((m) => m.consumerNumber === consumerNumber && m.date.slice(0, 7) === monthKey).pop() ?? null;

  // A round covers [month before, billing month]; tenant receipts in the month before
  // start from the readings taken the month before that.
  const metersFor = (key: string, bills: ReconciliationInput[]): EbRoundMeter[] => {
    const [year, month] = key.split("-").map(Number);
    const prevKey = prevMonthKeyOf(year, month);
    const [py, pm] = prevKey.split("-").map(Number);
    const startKey = prevMonthKeyOf(py, pm);
    const numbers = new Set<string>([
      ...meterReadings.map((m) => m.consumerNumber),
      ...bills.map((b) => b.consumer_number).filter((n): n is string => !!n),
    ]);
    return Array.from(numbers)
      .sort()
      .map((consumerNumber) => {
        const bill = bills.find((b) => b.consumer_number === consumerNumber);
        const ebReading = bill ? ebReadingOnBill(bill) : null;
        const startReading = lastReadingIn(consumerNumber, startKey);
        const endReading = lastReadingIn(consumerNumber, key);
        const carryForwardUnits = ebReading !== null && endReading ? ebReading - endReading.reading : null;
        const rate = bill && bill.units_consumed > 0 ? bill.total_amount / bill.units_consumed : 0;
        return {
          consumerNumber,
          startReading,
          endReading,
          sameWindowUnits: startReading && endReading ? endReading.reading - startReading.reading : null,
          ebReading,
          carryForwardUnits,
          carryForwardAmount: carryForwardUnits !== null ? carryForwardUnits * rate : null,
        };
      })
      .filter((m) => m.startReading || m.endReading || m.ebReading !== null);
  };

  const withCarryForward = (meters: EbRoundMeter[]) => ({
    meters,
    carryForwardUnits: meters.reduce((s, m) => s + (m.carryForwardUnits ?? 0), 0),
    carryForwardAmount: meters.reduce((s, m) => s + (m.carryForwardAmount ?? 0), 0),
  });

  const collections = ebCollectionsFrom(receipts);
  const collectionsFor = (key: string) => {
    const list = collections.filter((c) => c.roundKey === key);
    return { collections: list, extraCollected: list.reduce((s, c) => s + c.amount, 0) };
  };

  const billsByMonth = new Map<string, ReconciliationInput[]>();
  ebBills.forEach((r) => {
    const key = monthKeyOf(r.receipt_date);
    if (!billsByMonth.has(key)) billsByMonth.set(key, []);
    billsByMonth.get(key)!.push(r);
  });

  const coveredMonths = new Set<string>();

  const rounds: EbReconciliationRound[] = Array.from(billsByMonth.entries()).map(([key, bills]) => {
    const [year, month] = key.split("-").map(Number);
    const totalPaid = bills.reduce((sum, b) => sum + b.total_amount, 0);

    const prevKey = prevMonthKeyOf(year, month);
    coveredMonths.add(key);
    coveredMonths.add(prevKey);
    const extra = collectionsFor(key);
    const totalCharged =
      (usedByMonth.get(key)?.amount || 0) + (usedByMonth.get(prevKey)?.amount || 0) + extra.extraCollected;
    const unitsCharged = (usedByMonth.get(key)?.units || 0) + (usedByMonth.get(prevKey)?.units || 0);

    return {
      periodKey: key,
      billCount: bills.length,
      totalPaid,
      totalCharged,
      variance: totalPaid - totalCharged,
      unitsBilled: bills.reduce((sum, b) => sum + b.units_consumed, 0),
      unitsCharged,
      isPending: false,
      monthlyCharges: monthlyChargesFor(prevKey, key),
      bills: bills.map((b) => ({
        id: b.id,
        consumerNumber: b.consumer_number ?? null,
        amount: b.total_amount,
        unitsConsumed: b.units_consumed,
        receiptNo: b.receipt_no ?? null,
        paidDate: b.received_date ?? null,
        recordedDate: b.receipt_date,
        ebReading: ebReadingOnBill(b),
      })),
      ...withCarryForward(metersFor(key, bills)),
      ...extra,
    };
  });

  // Bills always land in an odd-numbered month, covering that month plus the
  // even-numbered month before it. So an uncovered even month belongs to the
  // same upcoming (not-yet-billed) round as the odd month right after it.
  const upcomingRoundKeyFor = (year: number, month: number) => {
    if (month % 2 === 1) return `${year}-${month.toString().padStart(2, "0")}`;
    const next = new Date(year, month, 1); // month is 1-indexed here, so this is next month
    return `${next.getFullYear()}-${(next.getMonth() + 1).toString().padStart(2, "0")}`;
  };

  // Months already charged to tenants but not yet claimed by any bill's window -
  // the EB bill for that period just hasn't arrived yet. Grouped into the same
  // 2-month window a real bill for that period would eventually cover.
  const pendingByRound = new Map<string, string[]>();
  usedByMonth.forEach((_value, key) => {
    if (coveredMonths.has(key)) return;
    const [year, month] = key.split("-").map(Number);
    const roundKey = upcomingRoundKeyFor(year, month);
    if (!pendingByRound.has(roundKey)) pendingByRound.set(roundKey, []);
    pendingByRound.get(roundKey)!.push(key);
  });

  pendingByRound.forEach((monthKeys, key) => {
    const monthlyCharges = monthlyChargesFor(...monthKeys);
    const extra = collectionsFor(key);
    const totalCharged = monthlyCharges.reduce((sum, m) => sum + m.amount, 0) + extra.extraCollected;
    rounds.push({
      periodKey: key,
      billCount: 0,
      totalPaid: 0,
      totalCharged,
      variance: -totalCharged,
      unitsBilled: 0,
      unitsCharged: monthlyCharges.reduce((sum, m) => sum + m.unitsConsumed, 0),
      isPending: true,
      monthlyCharges,
      bills: [],
      ...withCarryForward(metersFor(key, [])),
      ...extra,
    });
  });

  rounds.sort((a, b) => b.periodKey.localeCompare(a.periodKey));
  return rounds;
};

// EB bills land in odd months, so a round is that month plus the one before it.
const pad2 = (n: number) => n.toString().padStart(2, "0");

// The round (its bill month, YYYY-MM) that a given date falls in.
export const ebRoundKeyFor = (dateStr: string) => {
  const [year, month] = dateStr.split("-").map(Number);
  if (month % 2 === 1) return `${year}-${pad2(month)}`;
  const next = new Date(year, month, 1); // month is 1-indexed, so this is next month
  return `${next.getFullYear()}-${pad2(next.getMonth() + 1)}`;
};

export interface EbRunningBalance {
  roundCount: number;
  extraCollected: number;
  totalPaid: number;
  totalCharged: number;
  variance: number; // positive = paid EB more than collected from tenants, over all these rounds
  unitsBilled: number;
  unitsCharged: number;
}

// Totals across billed rounds only. You read tenant meters a few days before EB
// does, so each round is shifted by those days; the shift mostly cancels out
// from round to round, so the running total is a fairer signal than any one round.
export const computeEbRunningBalance = (rounds: EbReconciliationRound[]): EbRunningBalance => {
  const billed = rounds.filter((r) => !r.isPending);
  const sum = (pick: (r: EbReconciliationRound) => number) => billed.reduce((s, r) => s + pick(r), 0);
  const totalPaid = sum((r) => r.totalPaid);
  const totalCharged = sum((r) => r.totalCharged);
  return {
    roundCount: billed.length,
    extraCollected: sum((r) => r.extraCollected),
    totalPaid,
    totalCharged,
    variance: totalPaid - totalCharged,
    unitsBilled: sum((r) => r.unitsBilled),
    unitsCharged: sum((r) => r.unitsCharged),
  };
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

export const meterReadingFields = (c: EbReadingChange, reading: number): Partial<ReceiptData> => ({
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

// An EB bill's own figures. EB's reading is kept with the one before it; without it, 0 / units.
export const ebBillFields = (b: Pick<EbBillChange, "recordedDate" | "paidDate" | "unitsConsumed" | "amount" | "ebReading">) => ({
  receipt_date: b.recordedDate,
  received_date: b.paidDate,
  units_consumed: b.unitsConsumed,
  eb_rate_per_unit: b.unitsConsumed > 0 ? b.amount / b.unitsConsumed : 0,
  eb_charges: b.amount,
  total_amount: b.amount,
  eb_reading_last_month: b.ebReading !== null ? b.ebReading - b.unitsConsumed : 0,
  eb_reading_this_month: b.ebReading !== null ? b.ebReading : b.unitsConsumed,
});

export const newEbBillFields = (b: Omit<EbBillChange, "existingId">): Partial<ReceiptData> => ({
  ...ebBillFields(b),
  tenant_name: "EB bill paid",
  record_type: "eb_bill_paid",
  rent_amount: 0,
  payment_mode: "manual",
  consumer_number: b.consumerNumber,
});
