import { test } from "node:test";
import assert from "node:assert/strict";
import { whoOwes } from "../src/lib/outstanding.ts";

const row = (record_type: string, tenant_name: string, total_amount: number, more = {}) =>
  ({ id: `${record_type}-${tenant_name}-${total_amount}`, record_type, tenant_name, receipt_date: "2026-12-27", total_amount, ...more });

test("adds up bills, shortfall money and balances per tenant, largest first", () => {
  const owed = whoOwes([
    row("balance_due", "Paati", 29), row("eb_collection", "Paati", 200, { receipt_date: "2026-11-01" }),
    row("receipt", "Raji", 5019), row("receipt", "Raji", 100, { received_date: "1970-01-01" }), // how old rows say "not paid"
  ]);
  assert.deepEqual(owed.map((o) => [o.tenant, o.total]), [["Raji", 5119], ["Paati", 229]]);
  assert.deepEqual(owed[1].items.map((i) => i.kind), ["balance_due", "eb_collection"]); // newest first
});

test("leaves out what is paid, zero, or not owed by a tenant", () => {
  assert.deepEqual(whoOwes([
    row("receipt", "Raji", 5019, { received_date: "2026-12-21" }), row("balance_due", "Raji", 0),
    row("eb_bill_paid", "EB", 900), row("eb_used_aggregate", "All", 700), row("advance", "Raji", 20000), row("note", "Raji", 0),
  ]), []);
});
