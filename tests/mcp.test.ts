import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import mcp from "../netlify/functions/mcp.ts";

// Talks to the connector the way Claude does, with a stand-in for Airtable.
type Fields = Record<string, unknown>;
let rows: { id: string; createdTime: string; fields: Fields }[] = [];
let airtableCalls = 0;
let airtableDown = false;
const add = (fields: Fields) => {
  const row = { id: `rec${rows.length + 1}`, createdTime: "2026-12-27T00:00:00.000Z", fields };
  rows.push(row);
  return row;
};
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  airtableCalls++;
  const u = new URL(url);
  assert.equal(u.host, "api.airtable.com");
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (airtableDown) return respond({ error: { message: "down" } }, 503);
  const id = u.pathname.split("/")[4];
  if (init.method === "POST") return respond(add(JSON.parse(init.body as string).fields));
  if (init.method === "PATCH") {
    const row = rows.find((r) => r.id === id)!;
    Object.assign(row.fields, JSON.parse(init.body as string).fields);
    return respond(row);
  }
  if (init.method === "DELETE") {
    rows = rows.filter((r) => r.id !== id);
    return respond({ deleted: true });
  }
  const formula = u.searchParams.get("filterByFormula") ?? "";
  const month = formula.match(/'(\d{4}-\d{2})'$/)?.[1];
  const types = [...formula.matchAll(/\{record_type\}='(\w+)'/g)].map((m) => m[1]);
  return respond({
    records: rows.filter((r) => (month ? String(r.fields.receipt_date).startsWith(month) : types.includes(r.fields.record_type as string))),
  });
}) as typeof fetch;

const KEY = "test-key-test-key";
const receipt = (tenant_name: string, receipt_date: string, eb_reading_this_month: number, units_consumed: number, total_amount = 0) =>
  add({ record_type: "receipt", tenant_name, receipt_date, eb_reading_this_month, units_consumed, total_amount, eb_charges: units_consumed * 7 });

const connect = async (headers: Record<string, string> = { Authorization: `Bearer ${KEY}` }) => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://site.test/api/mcp"), {
      requestInit: { headers },
      fetch: async (url, init) => mcp(new Request(url, init as RequestInit)),
    })
  );
  return client;
};
const call = async (name: string, args: object = {}) => {
  const client = await connect();
  const res = (await client.callTool({ name, arguments: args as Fields })) as { isError?: boolean; content: { text: string }[] };
  return { error: Boolean(res.isError), text: res.content[0].text };
};
const ofType = (type: string) => rows.filter((r) => r.fields.record_type === type);

beforeEach(() => {
  process.env.APP_KEY = KEY;
  process.env.AIRTABLE_PAT = "test";
  process.env.AIRTABLE_BASE_ID = "test";
  rows = [];
  airtableCalls = 0;
  airtableDown = false;
  receipt("Maadi veedu", "2026-11-23", 2777, 35, 2745);
  receipt("Mani Saranya house", "2026-11-24", 15665, 0, 3000);
  receipt("Sudhaagar", "2026-11-23", 9010, 145, 4515);
});

test("without the right key nothing opens", async () => {
  for (const headers of [{}, { Authorization: "Bearer wrong" }, { "x-api-key": "wrong" }] as Record<string, string>[]) {
    await assert.rejects(connect(headers));
    const res = await mcp(new Request("https://site.test/api/mcp", { method: "POST", headers, body: "{}" }));
    assert.equal(res.status, 401);
  }
  assert.equal(airtableCalls, 0);
  await connect({ "x-api-key": KEY });
});

test("every tool has a title, and only reading tools skip Claude's question", async () => {
  const { tools } = await (await connect()).listTools();
  assert.ok(tools.every((t) => t.title && t.description));
  assert.deepEqual(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name), ["get_overview", "find_records", "preview_bills"]);
  assert.ok(tools.filter((t) => !t.annotations?.readOnlyHint).every((t) => t.annotations?.destructiveHint));
});

test("preview saves nothing; save needs the total that was shown", async () => {
  const input = { date: "2026-12-27", readings: [{ tenant: "Mani Saranya house", reading: 15918 }, { tenant: "Maadi veedu", reading: 2805 }] };
  const shown = JSON.parse((await call("preview_bills", input)).text);
  assert.equal(shown.total_of_all_bills, 3056 + 2696);
  assert.equal(rows.length, 3);

  assert.ok((await call("save_bills", { ...input, total_shown: 5000 })).error);
  assert.equal(rows.length, 3);

  assert.equal((await call("save_bills", { ...input, total_shown: 5752 })).error, false);
  assert.equal(ofType("receipt").length, 5);
  assert.ok((await call("save_bills", { ...input, total_shown: 5752 })).error); // said twice
  assert.equal(ofType("receipt").length, 5);
});

test("this month's exception changes the bill, keeps the reading, and is remembered", async () => {
  const input = {
    date: "2026-12-27", readings: [{ tenant: "Sudhaagar", reading: 9156 }],
    unit_adjustments: [{ tenant: "Sudhaagar", units: -20, reason: "Meters got mixed this month" }],
  };
  const shown = JSON.parse((await call("preview_bills", input)).text);
  assert.equal(shown.total_of_all_bills, 3500 + 126 * 7);
  await call("save_bills", { ...input, total_shown: shown.total_of_all_bills });
  const saved = ofType("receipt").at(-1)!.fields;
  assert.deepEqual([saved.eb_reading_this_month, saved.units_consumed], [9156, 126]);
  assert.match(String(ofType("note")[0].fields.receipt_no), /-20 units\. Meters got mixed/);

  const tooMuch = { ...input, date: "2027-01-27", readings: [{ tenant: "Sudhaagar", reading: 9160 }] };
  assert.match((await call("preview_bills", tooMuch)).text, /less than zero/);
});

test("the same tenant twice, an unknown tenant and an impossible date are refused", async () => {
  const twice = { readings: [{ tenant: "Sudhaagar", reading: 9156 }, { tenant: "Sudhaagar", reading: 9166 }] };
  assert.match((await call("preview_bills", twice)).text, /given twice/);
  assert.ok((await call("preview_bills", { readings: [{ tenant: "Kumar", reading: 1 }] })).error);
  assert.ok((await call("record_advance", { tenant: "Sudhaagar", amount: 1, paid_on: "2026-02-31" })).error);
  assert.equal(rows.length, 3);
});

test("a payment is marked once, on the right bill", async () => {
  assert.match((await call("mark_paid", { tenant: "Sudhaagar", bill_month: "2026-11", paid_on: "2026-12-01", how: "GPay" })).text, /paid ₹4515/);
  assert.equal(rows[2].fields.received_date, "2026-12-01");
  assert.ok((await call("mark_paid", { tenant: "Sudhaagar", bill_month: "2026-11" })).error);
  assert.ok((await call("mark_paid", { tenant: "Sudhaagar", bill_month: "2026-10" })).error);
});

test("advances and notes are kept, shown later, and not doubled", async () => {
  const advance = { tenant: "Sudhaagar", amount: 20000, paid_on: "2026-12-01", how: "Cash" };
  await call("record_advance", advance);
  assert.ok((await call("record_advance", advance)).error);
  await call("save_note", { text: "பாட்டி வீட்டுக்கு ஜனவரியில வாடகை மாறும்", about: "Paati first house" });
  const seen = JSON.parse((await call("get_overview")).text);
  assert.equal(seen.advances.length, 1);
  assert.equal(seen.notes[0].text, "பாட்டி வீட்டுக்கு ஜனவரியில வாடகை மாறும்");
  assert.deepEqual(seen.tenants[2].not_marked_paid, [{ date: "2026-11-23", total: 4515 }]);
  assert.equal(JSON.parse((await call("find_records", { types: ["advance"], tenant: "Sudhaagar" })).text).records[0].amount, 20000);
});

test("delete_note can never delete a bill", async () => {
  await call("save_note", { text: "old rule" });
  assert.ok((await call("delete_note", { id: "rec1" })).error);
  assert.equal((await call("delete_note", { id: ofType("note")[0].id })).error, false);
  assert.equal(rows.length, 3);
});

test("when Airtable is down, nothing sounds saved", async () => {
  airtableDown = true;
  for (const [name, args] of [["get_overview", {}], ["save_note", { text: "remember" }], ["save_bills", { readings: [{ tenant: "Sudhaagar", reading: 9156 }], total_shown: 1 }]] as const) {
    assert.ok((await call(name, args)).error, name);
  }
});
