// Money still to come from tenants. Pure functions, so the app and the Claude connector show the same sums.
// Three kinds of record can be owed: an unpaid bill, shortfall money a tenant was asked for, and a
// "balance_due": what is left of a bill that was paid short.

export const OWED_TYPES = ["receipt", "eb_collection", "balance_due"] as const;

export interface OwedInput {
  id: string;
  record_type: string;
  receipt_date: string;
  tenant_name?: string | null;
  received_date?: string | null;
  total_amount?: number | null;
  receipt_no?: string | null;
}

export interface OwedItem {
  id: string;
  kind: (typeof OWED_TYPES)[number];
  date: string; // bill date; for shortfall money, the 1st of the round's bill month
  amount: number;
  note: string | null;
}

export interface TenantOwes {
  tenant: string;
  total: number;
  items: OwedItem[]; // newest first
}

const money = (n: number) => Math.round(n * 100) / 100;

export const isPaid = (r: Pick<OwedInput, "received_date">) => Boolean(r.received_date) && r.received_date !== "1970-01-01";

// Who owes what, the largest sum first.
export const whoOwes = (rows: OwedInput[]): TenantOwes[] => {
  const byTenant = new Map<string, OwedItem[]>();
  for (const r of rows) {
    const kind = OWED_TYPES.find((t) => t === r.record_type);
    if (!kind || isPaid(r) || !((r.total_amount ?? 0) > 0)) continue;
    const name = r.tenant_name || "No name";
    const item = { id: r.id, kind, date: r.receipt_date, amount: r.total_amount!, note: r.receipt_no || null };
    byTenant.set(name, [...(byTenant.get(name) ?? []), item]);
  }
  return [...byTenant]
    .map(([tenant, items]) => ({
      tenant,
      total: money(items.reduce((sum, i) => sum + i.amount, 0)),
      items: items.sort((a, b) => b.date.localeCompare(a.date)),
    }))
    .sort((a, b) => b.total - a.total);
};
