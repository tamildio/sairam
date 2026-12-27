import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { handler as quickBill } from "../netlify/functions/quick-bill.ts";
import { handler as records } from "../netlify/functions/records.ts";

// A stand-in for Airtable: no test here touches the real base.
type Fields = Record<string, unknown>;
let rows: { id: string; createdTime: string; fields: Fields }[] = [];
let calls = 0;
const add = (fields: Fields) => {
  const row = { id: `rec${rows.length + 1}`, createdTime: "2026-12-27T00:00:00.000Z", fields };
  rows.push(row);
  return row;
};
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  calls++;
  const u = new URL(url);
  assert.equal(u.host, "api.airtable.com");
  const respond = (body: unknown) => new Response(JSON.stringify(body));
  if (init.method === "POST") return respond(add(JSON.parse(init.body as string).fields));
  if (init.method === "PATCH") {
    const row = rows.find((r) => u.pathname.endsWith(`/${r.id}`))!;
    Object.assign(row.fields, JSON.parse(init.body as string).fields);
    return respond(row);
  }
  const formula = u.searchParams.get("filterByFormula") ?? "";
  const month = formula.match(/'(\d{4}-\d{2})'$/)?.[1];
  return respond({
    records: rows.filter((r) =>
      month ? String(r.fields.receipt_date).startsWith(month) : !formula || r.fields.record_type === "receipt"
    ),
  });
}) as typeof fetch;

const KEY = "test-key-test-key";
const receipt = (tenant_name: string, receipt_date: string, eb_reading_this_month: number, units_consumed: number) =>
  add({ record_type: "receipt", tenant_name, receipt_date, eb_reading_this_month, units_consumed, eb_charges: units_consumed * 7 });

const call = async (handler: typeof quickBill, event: object) => {
  const res = (await handler({ headers: { "x-app-key": KEY }, ...event } as never, {} as never))!;
  return { status: res.statusCode, body: JSON.parse(res.body!) };
};
const bill = (body: object) => call(quickBill, { httpMethod: "POST", body: JSON.stringify({ date: "2026-12-27", ...body }) });

beforeEach(() => {
  process.env.APP_KEY = KEY;
  process.env.AIRTABLE_PAT = "test";
  process.env.AIRTABLE_BASE_ID = "test";
  rows = [];
  calls = 0;
  receipt("Maadi veedu", "2026-11-23", 2777, 35);
  receipt("Mani Saranya house", "2026-11-24", 15665, 0);
  receipt("Sudhaagar", "2026-11-23", 9010, 145);
});

test("both functions refuse a missing or wrong key before touching Airtable", async () => {
  for (const headers of [{}, { "x-app-key": "wrong" }]) {
    for (const [handler, httpMethod] of [[records, "GET"], [records, "DELETE"], [quickBill, "POST"]] as const) {
      assert.equal((await call(handler, { httpMethod, headers })).status, 401);
    }
  }
  assert.equal(calls, 0);
});

test("with no APP_KEY set, or a short one, the API stays closed", async () => {
  for (const key of ["", "short"]) {
    process.env.APP_KEY = key;
    assert.equal((await call(records, { httpMethod: "GET", headers: { "x-app-key": key } })).status, 500);
  }
  assert.equal(calls, 0);
});

test("the right key reads records", async () => {
  const res = await call(records, { httpMethod: "GET" });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 3);
});

test("a preview shows the total and saves nothing", async () => {
  const res = await bill({ readings: { Sudhaagar: "9,156" } });
  assert.equal(res.body.message, "Sudhaagar: 146 units, ₹4522\nSave?");
  assert.equal(res.body.saved, false);
  assert.equal(rows.length, 3);
});

test("confirming saves both shared-meter bills and the month totals", async () => {
  const readings = { "Mani Saranya house": "15918", "Maadi veedu": "2805" };
  const res = await bill({ readings, confirm: true });
  assert.equal(res.body.saved, true);
  const find = (type: string, name: string) =>
    rows.filter((r) => r.fields.record_type === type && r.fields.tenant_name === name && String(r.fields.receipt_date) >= "2026-12");
  const [mani] = find("receipt", "Mani Saranya house");
  assert.deepEqual(
    [mani.fields.eb_reading_last_month, mani.fields.eb_reading_this_month, mani.fields.units_consumed, mani.fields.total_amount],
    [15665, 15673, 8, 3056]
  );
  assert.equal(find("receipt", "Maadi veedu")[0].fields.total_amount, 2696);
  assert.equal(find("eb_bill_aggregate", "Tenant EB bill")[0].fields.units_consumed, 36);
  assert.equal(find("eb_used_aggregate", "Tenant EB Used")[0].fields.receipts_count, 2);

  // A third bill updates the same totals rows rather than adding new ones.
  await bill({ readings: { Sudhaagar: 9156 }, confirm: true });
  assert.equal(find("eb_bill_aggregate", "Tenant EB bill").length, 1);
  assert.equal(find("eb_bill_aggregate", "Tenant EB bill")[0].fields.units_consumed, 182);
});

test("confirming twice doesn't make a second bill", async () => {
  await bill({ readings: { Sudhaagar: 9156 }, confirm: true });
  const before = rows.length;
  const again = await bill({ readings: { Sudhaagar: 9156 }, confirm: true });
  assert.match(again.body.message, /already has a bill for this month/);
  assert.equal(rows.length, before);
});

test("one bad reading saves nothing, and a misheard word is refused", async () => {
  const res = await bill({ readings: { Sudhaagar: 9156, "Maadi veedu": 100 }, confirm: true });
  assert.equal(res.body.ok, false);
  assert.match((await bill({ readings: { Sudhaagar: "ninety one" }, confirm: true })).body.message, /not a number/);
  assert.equal(rows.length, 3);
});

test("a dictated sentence works the same way", async () => {
  const res = await bill({ text: "Saranya 15,918 Maadi 2805" });
  assert.equal(res.body.message, "Mani Saranya house: 8 units, ₹3056\nMaadi veedu: 28 units, ₹2696\nSave?");
  assert.match((await bill({ text: "hello" })).body.message, /No tenant's name/);
  assert.equal(rows.length, 3);
});

test("saving an advance lets Airtable add the new record type; other rows don't", async () => {
  const sent: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    if (init.method === "POST") sent.push(JSON.parse(init.body as string));
    return realFetch(url, init);
  }) as typeof fetch;
  try {
    for (const record_type of ["advance", "receipt"]) {
      const res = await call(records, { httpMethod: "POST", body: JSON.stringify({ record_type, total_amount: 20000 }) });
      assert.equal(res.status, 201);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sent.map((b) => b.typecast), [true, undefined]);
});
