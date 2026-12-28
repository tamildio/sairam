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
  if (init.method === "POST") {
    const body = JSON.parse(init.body as string);
    return respond(body.records ? { records: body.records.map((r: { fields: Fields }) => add(r.fields)) } : add(body.fields));
  }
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
    records: rows.filter((r) => (month ? String(r.fields.receipt_date).startsWith(month) : !formula || types.includes(r.fields.record_type as string))),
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
  assert.deepEqual(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name), ["get_overview", "find_records", "get_eb_rounds", "preview_eb_round", "split_amount", "preview_bills", "preview_change"]);
  assert.ok(tools.filter((t) => !t.annotations?.readOnlyHint).every((t) => t.annotations?.destructiveHint));
});

test("preview saves nothing; save needs the total that was shown", async () => {
  const input = { date: "2026-12-27", readings: [{ tenant: "Mani Saranya house", reading: 15918 }, { tenant: "Maadi veedu", reading: 2805 }] };
  const shown = JSON.parse((await call("preview_bills", input)).text);
  assert.equal(shown.total_of_all_bills, 3056 + 2696);
  assert.equal(rows.length, 3);

  assert.ok((await call("save_bills", { ...input, total_shown: 5000 })).error);
  assert.equal(rows.length, 3);

  const saved = await call("save_bills", { ...input, total_shown: 5752 });
  assert.equal(saved.error, false);
  const links = JSON.parse(saved.text).bills.map((b: Fields) => b.receipt_link);
  assert.deepEqual(links, ofType("receipt").slice(-2).map((r) => `https://sairamapp.netlify.app/?tab=receipts&receipt=${r.id}`));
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
  assert.deepEqual(seen.still_to_collect.find((o: Fields) => o.tenant === "Sudhaagar").for.map((i: Fields) => [i.date, i.amount]), [["2026-11-23", 4515]]);
  assert.equal(JSON.parse((await call("find_records", { types: ["advance"], tenant: "Sudhaagar" })).text).records[0].amount, 20000);
});

const change = async (input: object) => {
  const shown = JSON.parse((await call("preview_change", input)).text);
  return { shown, saved: await call("save_change", { ...input, check: shown.check ?? "none" }) };
};
const full = (over: Fields = {}) =>
  add({ record_type: "receipt", tenant_name: "Sudhaagar", receipt_date: "2026-12-27", eb_reading_last_month: 9010, eb_reading_this_month: 9156,
    units_consumed: 146, eb_rate_per_unit: 7, eb_charges: 1022, rent_amount: 3500, total_amount: 4522, ...over });

test("a bill's date and payment can be corrected, and the old values are logged", async () => {
  const { id } = full();
  const { shown, saved } = await change({ id, set: { date: "2026-12-21", paid_on: "2026-12-21" } });
  assert.deepEqual([shown.before, shown.after], [{ date: "2026-12-27", paid_on: null }, { date: "2026-12-21", paid_on: "2026-12-21" }]);
  assert.equal(saved.error, false);
  const bill = rows.find((r) => r.id === id)!.fields;
  assert.deepEqual([bill.receipt_date, bill.received_date, bill.total_amount], ["2026-12-21", "2026-12-21", 4522]);
  assert.deepEqual(JSON.parse(String(ofType("change_log")[0].fields.receipt_no)).before, { date: "2026-12-27", paid_on: null });
});

test("a corrected reading or rent carries through to the sums; a given total is kept with a warning", async () => {
  const { id } = full();
  assert.deepEqual((await change({ id, set: { reading: 9150 } })).shown.after, { reading: 9150, units: 140, eb: 980, total: 4480 });
  assert.equal(ofType("eb_bill_aggregate")[0].fields.units_consumed, 140);
  assert.equal((await change({ id, set: { rent: 3700 } })).shown.after.total, 4680);
  const discount = await change({ id, set: { total: 4600 } });
  assert.match(discount.shown.warnings[0], /do not add up/);
  assert.equal((await change({ id, set: { rent: 3500 } })).shown.after.total, 4400); // the discount stays
});

test("moving a bill to another month refreshes both months", async () => {
  const { id } = full();
  await change({ id, set: { date: "2026-10-30" } });
  const units = (month: string) => ofType("eb_bill_aggregate").find((r) => String(r.fields.receipt_date).startsWith(month))!.fields.units_consumed;
  assert.deepEqual([units("2026-10"), units("2026-12")], [146, 0]);
});

test("a correction needs its own preview, and stops if the record changed since", async () => {
  const { id, fields } = full();
  const input = { id, set: { date: "2026-12-21" } };
  assert.ok((await call("save_change", { ...input, check: "guess" })).error);
  const { check } = JSON.parse((await call("preview_change", input)).text);
  assert.ok((await call("save_change", { id, set: { date: "2026-12-22" }, check })).error);
  fields.rent_amount = 1;
  assert.ok((await call("save_change", { ...input, check })).error);
  assert.equal(fields.receipt_date, "2026-12-27");
  assert.equal(ofType("change_log").length, 0);
});

test("new records of any kind can be added; totals rows and nonsense are refused", async () => {
  await change({ type: "eb_bill_paid", set: { main_meter: "123", date: "2026-11-20", total: 900, units: 100 } });
  assert.equal(ofType("eb_bill_paid")[0].fields.total_amount, 900);
  const { id } = add({ record_type: "eb_used_aggregate", receipt_date: "2026-12-01" });
  const { id: billId } = full();
  for (const bad of [{ id, set: { units: 1 } }, { set: { units: 1 } }, { id: billId, set: {} }, { id: billId, set: { reading: 1 } },
    { id: billId, set: { date: "2026-02-31" } }, { id: billId, set: { colour: "red" } }, { type: "receipt", set: { date: "2026-12-01" } }]) {
    assert.ok((await call("preview_change", bad)).error, JSON.stringify(bad));
  }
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

// A November round: EB billed 3000, tenants were charged 2134 over October and November.
const novemberRound = () => {
  rows = [];
  const tenants = { Rajalakshmi: 153, Sudhaagar: 70, "Paati first house": 23, "Maadi veedu": 14 } as const;
  for (const [name, units] of Object.entries(tenants)) receipt(name, "2026-11-23", 1000, units);
  add({ record_type: "eb_used_aggregate", receipt_date: "2026-11-01", total_amount: 2134, units_consumed: 260 });
  add({ record_type: "eb_bill_paid", receipt_date: "2026-11-25", total_amount: 3000, units_consumed: 400, consumer_number: "1", eb_reading_last_month: 0, eb_reading_this_month: 400 });
};
const four = ["Rajalakshmi", "Sudhaagar", "Paati first house", "Maadi veedu"];

test("Claude sees the same shortfall as the app, before and after a collection", async () => {
  novemberRound();
  const round = async () => JSON.parse((await call("get_eb_rounds")).text).rounds[0];
  assert.deepEqual([(await round()).round, (await round()).difference], ["2026-11", 866]);

  // Said in December, for the November round.
  const { shown } = await change({ type: "eb_collection", set: { tenant: "Sudhaagar", total: 200, date: "2026-10-15", paid_on: "2026-12-21" } });
  assert.equal(shown.after.date, "2026-11-01");
  assert.match(shown.warnings[0], /billed in 2026-11/);
  const after = await round();
  assert.equal(after.difference, 666);
  assert.equal(after.extra_collected[0].amount, 200);

  const again = JSON.parse((await call("preview_change", { type: "eb_collection", set: { tenant: "Sudhaagar", total: 200, date: "2026-11-05" } })).text);
  assert.match(again.warnings.join(" "), /already has ₹200 .*same money/);
  const december = JSON.parse((await call("preview_change", { type: "eb_collection", set: { tenant: "Sudhar", total: 200, date: "2026-12-27" } })).text);
  assert.equal(december.after.date, "2027-01-01");
  assert.match(december.warnings.join(" "), /not one of the current tenants/);
});

test("a shortfall is shared out exactly, less what was already given", async () => {
  novemberRound();
  await change({ type: "eb_collection", set: { tenant: "Sudhaagar", total: 200, date: "2026-11-01", paid_on: "2026-12-21" } });
  const split = async (args: object) => JSON.parse((await call("split_amount", { round: "2026-11", tenants: four, ...args })).text);

  const equal = await split({ by: "equal" });
  assert.deepEqual(equal.shares.map((s: Fields) => s.share), [217, 217, 216, 216]);
  assert.equal(equal.shares[1].still_to_give, 17);
  const byUnits = await split({ by: "units" });
  assert.deepEqual(byUnits.shares.map((s: Fields) => s.share), [510, 233, 76, 47]);
  assert.deepEqual((await split({ by: "equal", amount: 800 })).shares.map((s: Fields) => s.share), [200, 200, 200, 200]);

  assert.ok((await call("split_amount", { round: "2026-09", tenants: four, by: "equal" })).error);
  assert.ok((await call("split_amount", { round: "2026-11", tenants: ["Mani Saranya house"], by: "units" })).error);
});

test("shortfall money that was asked for but not received stays visible as owed", async () => {
  novemberRound();
  const { shown } = await change({ type: "eb_collection", set: { tenant: "Sudhaagar", total: 200, date: "2026-11-01", paid_on: "2026-12-21", how: "Cash" } });
  assert.equal(shown.after.how, "Cash");
  const id = ofType("eb_collection")[0].id;

  // It was never received: clearing the date clears how it was paid too.
  await change({ id, set: { paid_on: null } });
  assert.equal(ofType("eb_collection")[0].fields.received_date, null);
  assert.equal(ofType("eb_collection")[0].fields.payment_mode, null);

  const round = JSON.parse((await call("get_eb_rounds")).text).rounds[0];
  assert.equal(round.extra_collected[0].received, "not received yet");
  assert.equal(round.difference, 666); // counted as charged, like an unpaid bill
  const split = JSON.parse((await call("split_amount", { round: "2026-11", tenants: four, by: "equal" })).text);
  assert.deepEqual([split.shares[1].already_given, split.shares[1].asked_but_not_received], [0, 200]);

  const bill = ofType("receipt").find((r) => r.fields.tenant_name === "Sudhaagar")!;
  await change({ id: bill.id, set: { note: "₹29 still to come" } });
  const seen = JSON.parse((await call("get_overview")).text);
  const own = seen.tenants.find((t: Fields) => t.name === "Sudhaagar");
  assert.equal(seen.still_to_collect.find((o: Fields) => o.tenant === "Sudhaagar").for.find((i: Fields) => i.type === "eb_collection").amount, 200);
  assert.equal(own.notes_on_bills[0].note, "₹29 still to come");
});

test("a wish for the app is kept, found again, and can be taken back", async () => {
  const saved = await call("save_feature_request", { what: "Show the note under a paid bill", where: "Receipts", why: "₹29 was still to come and could not be seen" });
  assert.match(saved.text, /not built yet/);
  const [request] = JSON.parse((await call("find_records", { types: ["feature_request"] })).text).records;
  assert.equal(request.text, "Show the note under a paid bill\nWhere: Receipts\nWhy: ₹29 was still to come and could not be seen");
  assert.equal(request.built_on, null);
  assert.equal(JSON.parse((await call("get_overview")).text).notes.length, 0); // not a rule to follow

  assert.ok((await call("delete_note", { id: ofType("receipt")[0].id })).error); // never a bill
  await call("delete_note", { id: request.id });
  assert.equal(ofType("feature_request").length, 0);
});

test("the overview says whether the last bill is paid, and links to it", async () => {
  const { id } = full({ received_date: "2026-12-21", payment_mode: "kvb-amma" });
  const seen = JSON.parse((await call("get_overview")).text);
  const own = seen.tenants.find((t: Fields) => t.name === "Sudhaagar");
  assert.equal(own.last_bill.paid_on, "2026-12-21");
  assert.equal(own.last_bill.receipt_link, `https://sairamapp.netlify.app/?tab=receipts&receipt=${id}`);
  assert.deepEqual(seen.still_to_collect.find((o: Fields) => o.tenant === "Sudhaagar").for.map((i: Fields) => i.date), ["2026-11-23"]); // only the older one
});

test("the rest of a bill paid short is owed until it comes", async () => {
  full({ received_date: "2026-12-21" });
  const owes = async () => JSON.parse((await call("get_overview")).text).still_to_collect.find((o: Fields) => o.tenant === "Sudhaagar");
  const before = (await owes()).total;
  await change({ type: "balance_due", set: { tenant: "Sudhaagar", date: "2026-12-27", total: 29, paid_on: null, note: "Gave 4493 of 4522" } });
  assert.equal((await owes()).total, before + 29);

  const again = JSON.parse((await call("preview_change", { type: "balance_due", set: { tenant: "Sudhaagar", date: "2026-12-27", total: 29 } })).text);
  assert.match(again.warnings.join(), /same money/);
  const unpaidBill = JSON.parse((await call("preview_change", { type: "balance_due", set: { tenant: "Sudhaagar", date: "2026-11-23", total: 29 } })).text);
  assert.match(unpaidBill.warnings.join(), /counted twice/);

  await change({ id: ofType("balance_due")[0].id, set: { paid_on: "2026-12-28", how: "Cash" } });
  assert.equal((await owes()).total, before);
});

test("the preview explains the shared meter, so the right figure is not taken for a mistake", async () => {
  rows = [];
  receipt("Maadi veedu", "2026-11-23", 2777, 35);
  receipt("Mani Saranya house", "2026-11-24", 15665, 0);
  const readings = [{ tenant: "Maadi veedu", reading: 2805 }, { tenant: "Mani Saranya house", reading: 15918 }];
  const both = JSON.parse((await call("preview_bills", { readings, date: "2026-12-28" })).text);
  assert.deepEqual(both.bills.map((b: Fields) => [b.units, b.total]), [[28, 2696], [8, 3056]]);
  assert.match(both.shared_meter, /moved 36 units \(15882 to 15918\).*used 28 of them.*so 8 are left/);
  assert.match(both.shared_meter, /15918 - 2805 .* \+ 2560 .* = 15673/);

  receipt("Maadi veedu", "2026-12-21", 2805, 28); // its bill is already saved
  const alone = JSON.parse((await call("preview_bills", { readings: [readings[1]], date: "2026-12-28" })).text);
  assert.equal(alone.bills[0].units, 8);
  assert.match(alone.shared_meter, /15918 - 2805/);
  const other = JSON.parse((await call("preview_bills", { readings: [{ tenant: "Maadi veedu", reading: 2900 }], date: "2027-01-20" })).text);
  assert.equal(other.shared_meter, undefined);
});

test("an EB round is checked, shown and saved in one go", async () => {
  rows = [];
  const old = (consumer_number: string, units_consumed: number, reading: number) =>
    add({ record_type: "eb_bill_paid", consumer_number, receipt_date: "2026-11-25", received_date: "2026-12-05", units_consumed, total_amount: 3000, eb_reading_last_month: reading - units_consumed, eb_reading_this_month: reading });
  old("09270003185", 635, 26978); old("092700031893", 314, 5670); old("09270003636", 623, 16602);
  add({ record_type: "eb_meter_reading", consumer_number: "09270003185", receipt_date: "2026-12-21", eb_reading_this_month: 27246 });
  add({ record_type: "eb_used_aggregate", receipt_date: "2026-12-01", units_consumed: 446, total_amount: 3122 });

  const input = {
    bill_date: "2027-01-24", paid_on: "2027-02-03", my_readings_date: "2027-01-20", my_readings: [{ meter: "3185", reading: 27500 }],
    bills: [{ meter: "3185", units: 600, amount: 3000, eb_reading: 27578 }, { meter: "1893", amount: 500, eb_reading: 5970 }],
  };
  const before = rows.length;
  const shown = JSON.parse((await call("preview_eb_round", input)).text);
  assert.equal(rows.length, before);
  assert.deepEqual(shown.bills.map((b: Fields) => [b.main_meter, b.units]), [["09270003185", 600], ["092700031893", 300]]); // the second from EB's reading
  assert.deepEqual(shown.still_missing, { bills: ["09270003636"], my_readings: ["092700031893", "09270003636"] });
  assert.deepEqual(shown.warnings, []);
  assert.equal(shown.my_readings[0].units_since, 254);
  assert.equal(shown.round_after_this.difference, 3500 - 3122);

  assert.ok((await call("save_eb_round", { ...input, paid_on: "2027-02-04", check: shown.check })).error); // not what was shown
  assert.equal(rows.length, before);
  const callsBefore = airtableCalls;
  assert.equal((await call("save_eb_round", { ...input, check: shown.check })).error, false);
  assert.equal(airtableCalls - callsBefore, 2); // read once, write once
  assert.equal(rows.length, before + 3);
  const saved = rows.find((r) => r.fields.record_type === "eb_bill_paid" && r.fields.receipt_date === "2027-01-24")!.fields;
  assert.deepEqual([saved.eb_reading_last_month, saved.eb_reading_this_month, saved.eb_rate_per_unit, saved.tenant_name], [26978, 27578, 5, "EB bill paid"]);

  assert.match((await call("preview_eb_round", input)).text, /already has a bill for that round/);
  const more = (bill: Fields, over: Fields = {}) => call("preview_eb_round", { bills: [bill], bill_date: "2027-01-24", paid_on: "2027-02-03", ...over });
  assert.match((await more({ meter: "3636", units: 300, amount: 900, eb_reading: 16992 })).text, /should now be 16902.*misheard/);
  assert.match((await more({ meter: "9999", units: 300, amount: 900 })).text, /no main meter/);
  assert.match((await more({ meter: "3636", amount: 900 })).text, /how many units/);
  assert.match((await more({ meter: "3636", units: 300, amount: 900 }, { bill_date: "2027-02-01" })).text, /odd months/);
  assert.match((await more({ meter: "3636", units: 300, amount: 900 }, { paid_on: undefined })).text, /which date was the EB bill paid/);
  assert.match((await call("preview_eb_round", { my_readings: [{ meter: "3185", reading: 100 }], my_readings_date: "2027-02-20" })).text, /lower than the last reading, 27500/);
});
