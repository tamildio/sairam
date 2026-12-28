import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateBill, commonMeterFor, type PastReceipt } from "../src/lib/billing.ts";

const receipt = (tenant_name: string, receipt_date: string, eb_reading_this_month: number, units_consumed: number): PastReceipt =>
  ({ tenant_name, record_type: "receipt", receipt_date, eb_reading_this_month, units_consumed });

// Real shape of the data at the end of Nov 2026.
const past = [
  receipt("Maadi veedu", "2026-10-13", 2742, 9),
  receipt("Maadi veedu", "2026-11-23", 2777, 35),
  receipt("Mani Saranya house", "2026-10-13", 15665, 15),
  receipt("Mani Saranya house", "2026-11-24", 15665, 0),
  receipt("Sudhaagar", "2026-10-12", 8865, 82),
  receipt("Sudhaagar", "2026-11-23", 9010, 145),
];
const date = "2026-12-27";
const bill = (r: PastReceipt[], input: Parameters<typeof calculateBill>[1]) => {
  const result = calculateBill(r, input);
  assert.ok(result.ok, !result.ok ? result.error : "");
  return result.ok ? result.bill : null!;
};
const error = (r: PastReceipt[], input: Parameters<typeof calculateBill>[1]) => {
  const result = calculateBill(r, input);
  assert.ok(!result.ok, "expected an error");
  return !result.ok ? result.error : "";
};

test("a normal tenant matches the bill the app made", () => {
  const b = bill(past, { tenant: "Sudhaagar", reading: 9156, date });
  assert.deepEqual([b.units, b.ebCharges, b.total, b.warning], [146, 1022, 4522, null]);
});

test("Mani Saranya's bill shows the adjusted reading, not the common meter", () => {
  const b = bill(past, { tenant: "Mani Saranya house", reading: 15918, date, subReading: 2805 });
  assert.deepEqual([b.lastReading, b.reading, b.units, b.total], [15665, 15673, 8, 3056]);
});

test("Maadi veedu's saved bill for the month is used when no reading is given", () => {
  const saved = [...past, receipt("Maadi veedu", "2026-12-21", 2805, 28)];
  assert.equal(bill(saved, { tenant: "Mani Saranya house", reading: 15918, date }).units, 8);
});

test("Mani Saranya is refused until Maadi veedu's reading is known", () => {
  assert.match(error(past, { tenant: "Mani Saranya house", reading: 15918, date }), /Give Maadi veedu's reading too/);
});

test("a negative remainder is refused (April 2026: 36 on the meter, 174 for Maadi)", () => {
  assert.match(error(past, { tenant: "Mani Saranya house", reading: 15918, date, subReading: 2777 + 174 }), /same day/);
});

test("the month after continues from the adjusted reading", () => {
  const dec = [...past, receipt("Maadi veedu", "2026-12-21", 2805, 28), receipt("Mani Saranya house", "2026-12-27", 15673, 8)];
  // Common meter +50, Maadi veedu +30.
  const b = bill(dec, { tenant: "Mani Saranya house", reading: 15968, date: "2027-01-24", subReading: 2835 });
  assert.deepEqual([b.lastReading, b.reading, b.units], [15673, 15693, 20]);
});

test("if Mani Saranya skips a month, both months of Maadi veedu come off", () => {
  const r = [...past, receipt("Maadi veedu", "2026-12-21", 2805, 28)];
  // Common meter +86 since Nov, Maadi veedu +58.
  assert.equal(bill(r, { tenant: "Mani Saranya house", reading: 15968, date: "2027-01-20", subReading: 2835 }).units, 28);
});

test("lower reading, second bill in a month, older date and unknown tenant are refused", () => {
  assert.match(error(past, { tenant: "Sudhaagar", reading: 9000, date }), /lower than the last reading/);
  assert.match(error(past, { tenant: "Sudhaagar", reading: 9200, date: "2026-11-30" }), /already has a bill for this month/);
  assert.match(error(past, { tenant: "Sudhaagar", reading: 9200, date: "2026-09-30" }), /later bill/);
  assert.match(error(past, { tenant: "Someone", reading: 1, date }), /no tenant/);
  assert.match(error(past, { tenant: "Sudhaagar", reading: NaN, date }), /not a number/);
});

test("a misheard reading gets a warning", () => {
  assert.match(bill(past, { tenant: "Sudhaagar", reading: 9516, date }).warning!, /much higher than usual/);
});

test("the common meter can be read back from the two saved bills", () => {
  const row = (tenant_name: string, receipt_date: string, eb_reading_last_month: number, eb_reading_this_month: number) =>
    ({ tenant_name, receipt_date, eb_reading_last_month, eb_reading_this_month });
  const mani = row("Mani Saranya house", "2026-12-21", 15665, 15673);
  const maadi = row("Maadi veedu", "2026-12-28", 2777, 2805);
  assert.deepEqual(commonMeterFor(mani, [maadi, mani]), { from: 15882, to: 15918, units: 36, subUnits: 28, left: 8 });
  assert.equal(commonMeterFor(mani, [mani]), null); // the other bill isn't there
  assert.equal(commonMeterFor(maadi, [maadi, mani]), null); // another tenant's bill
  assert.equal(commonMeterFor(row("Mani Saranya house", "2026-10-13", 15650, 15665), [row("Maadi veedu", "2026-10-13", 2733, 2742)]), null); // made by hand
});
