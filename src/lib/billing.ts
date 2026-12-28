// The rules for turning meter readings into tenant bills. Pure functions with no browser or
// network code, so the app's form and the quick-bill Netlify function share one calculation.

export const TENANTS = [
  { name: "Maadi veedu", rent: 2500 },
  { name: "Rajalakshmi", rent: 3500 },
  { name: "Sudhaagar", rent: 3500 },
  { name: "Mani Saranya house", rent: 3000 },
  { name: "Paati first house", rent: 3500 },
];

export const EB_RATE_PER_UNIT = 7;

// Mani Saranya house has no meter of its own: its meter also counts everything Maadi veedu
// uses. Its bills show an adjusted reading that moves only by its own units:
//
//   adjusted = common meter - Maadi veedu's meter + offset
//
// The offset lines this up with the bills made by hand up to Nov 2026, when the common meter
// showed 15882, Maadi veedu 2777, and the bill said 15665.
export const SHARED_METER = {
  tenant: "Mani Saranya house",
  subTenant: "Maadi veedu",
  offset: 15665 - (15882 - 2777),
};

export interface PastReceipt {
  tenant_name: string;
  record_type: string;
  receipt_date: string;
  eb_reading_this_month: number;
  units_consumed: number;
}

export interface Bill {
  tenant: string;
  date: string;
  // As shown on the bill; for a shared meter this is the adjusted reading.
  lastReading: number;
  reading: number;
  units: number;
  rate: number;
  ebCharges: number;
  rent: number;
  total: number;
  warning: string | null;
  // Units added (or taken off, if negative) by hand this month, already counted in `units`.
  adjustment?: number;
}

export type BillResult = { ok: true; bill: Bill } | { ok: false; error: string };

export const monthOf = (date: string) => date.slice(0, 7);

const receiptsOf = (receipts: PastReceipt[], tenant: string) =>
  receipts
    .filter((r) => r.record_type === "receipt" && r.tenant_name === tenant)
    .sort((a, b) => b.receipt_date.localeCompare(a.receipt_date));

// Turns the common meter's reading into the one Mani Saranya's bill shows. `subReading` is
// Maadi veedu's reading this month if it isn't saved yet; null result = it isn't known.
export const adjustedReading = (receipts: PastReceipt[], date: string, commonReading: number, subReading?: number) => {
  const sub =
    subReading ??
    receiptsOf(receipts, SHARED_METER.subTenant).find((r) => monthOf(r.receipt_date) === monthOf(date))?.eb_reading_this_month;
  return sub === undefined ? null : commonReading - sub + SHARED_METER.offset;
};

type BillRow = Pick<PastReceipt, "tenant_name" | "receipt_date" | "eb_reading_this_month"> & { eb_reading_last_month: number };

// The way back: what the common meter showed, from the two saved bills of a month. For the owner
// only. null for other tenants, without the other bill, or for bills made by hand before Dec 2026.
export const commonMeterFor = (bill: BillRow, receipts: BillRow[]) => {
  const month = monthOf(bill.receipt_date);
  if (bill.tenant_name !== SHARED_METER.tenant || month < "2026-12") return null;
  const sub = receipts.find((r) => r.tenant_name === SHARED_METER.subTenant && monthOf(r.receipt_date) === month);
  if (!sub) return null;
  const from = bill.eb_reading_last_month - SHARED_METER.offset + sub.eb_reading_last_month;
  const to = bill.eb_reading_this_month - SHARED_METER.offset + sub.eb_reading_this_month;
  const subUnits = sub.eb_reading_this_month - sub.eb_reading_last_month;
  return { from, to, units: to - from, subUnits, left: to - from - subUnits };
};

export const calculateBill = (
  receipts: PastReceipt[],
  { tenant, reading: meterReading, date, subReading, rate = EB_RATE_PER_UNIT, adjustment = 0 }: {
    tenant: string;
    // What the meter shows. For Mani Saranya house that is the common meter.
    reading: number;
    date: string;
    subReading?: number;
    rate?: number;
    adjustment?: number;
  }
): BillResult => {
  const fail = (error: string): BillResult => ({ ok: false, error });

  const known = TENANTS.find((t) => t.name === tenant);
  if (!known) return fail(`There is no tenant called "${tenant}".`);
  if (!Number.isFinite(meterReading) || meterReading < 0) return fail(`${tenant}: the reading is not a number.`);

  const past = receiptsOf(receipts, tenant);
  const sameMonth = past.find((r) => monthOf(r.receipt_date) === monthOf(date));
  if (sameMonth) return fail(`${tenant} already has a bill for this month, dated ${sameMonth.receipt_date}.`);
  if (past[0] && past[0].receipt_date > date) {
    return fail(`${tenant} already has a later bill, dated ${past[0].receipt_date}.`);
  }

  if (!past[0]) return fail(`${tenant} has no earlier reading. Make the first bill in the app.`);
  const lastReading = past[0].eb_reading_this_month;

  const shared = tenant === SHARED_METER.tenant;
  const reading = shared ? adjustedReading(receipts, date, meterReading, subReading) : meterReading;
  if (reading === null) {
    return fail(`${tenant} shares a meter with ${SHARED_METER.subTenant}. Give ${SHARED_METER.subTenant}'s reading too.`);
  }

  const metered = reading - lastReading;
  if (metered < 0) {
    return fail(
      shared
        ? `${tenant}: ${SHARED_METER.subTenant} used ${-metered} units more than the common meter moved. ` +
            `Check that both readings were taken on the same day.`
        : `${tenant}: ${reading} is lower than the last reading, ${lastReading}. Check the meter.`
    );
  }

  const units = metered + adjustment;
  if (!Number.isFinite(units) || units < 0) {
    return fail(`${tenant}: taking off ${-adjustment} units leaves less than zero (the meter moved ${metered}).`);
  }

  const highest = Math.max(0, ...past.slice(0, 6).map((r) => r.units_consumed));
  const warning =
    units > 50 && units > highest * 2 ? `${units} units is much higher than usual (highest recently: ${highest}).` : null;

  const ebCharges = units * rate;
  return {
    ok: true,
    bill: {
      tenant, date, lastReading, reading, units, rate, ebCharges,
      rent: known.rent, total: known.rent + ebCharges, warning,
      ...(adjustment ? { adjustment } : {}),
    },
  };
};
