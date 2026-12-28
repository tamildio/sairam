import type { Handler } from "@netlify/functions";
import { airtableRequest, listAll, toRecord } from "../lib/airtable.ts";
import { checkAppKey } from "../lib/auth.ts";

// Thin proxy in front of a single Airtable table. Keeps the Personal Access
// Token server-side; the browser only ever talks to this function.
const RECORD_TYPES = ["receipt", "eb_bill_paid", "eb_bill_aggregate", "eb_used_aggregate", "eb_meter_reading", "eb_collection", "advance", "feature_request", "balance_due"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Optional server-side narrowing so the browser doesn't have to download (and
// Airtable doesn't have to paginate through) the whole table:
//   types=receipt,eb_bill_paid   since=YYYY-MM-DD   until=YYYY-MM-DD (both inclusive, on receipt_date)
//   unpaid=1 (no received date; 1970-01-01 is how old rows say the same)
const buildFilter = (params: Record<string, string | undefined>) => {
  const clauses: string[] = [];

  const types = params.types?.split(",").filter((t) => RECORD_TYPES.includes(t)) ?? [];
  if (types.length > 0) {
    clauses.push(`OR(${types.map((t) => `{record_type}='${t}'`).join(",")})`);
  }
  if (params.tenant) {
    const escaped = params.tenant.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    clauses.push(`{tenant_name}='${escaped}'`);
  }
  if (params.since && ISO_DATE.test(params.since)) {
    clauses.push(`NOT(IS_BEFORE({receipt_date},'${params.since}'))`);
  }
  if (params.until && ISO_DATE.test(params.until)) {
    clauses.push(`NOT(IS_AFTER({receipt_date},'${params.until}'))`);
  }

  if (params.unpaid) {
    clauses.push("IF({received_date},IS_BEFORE({received_date},'1971-01-01'),TRUE())");
  }

  return clauses.length > 0 ? `AND(${clauses.join(",")})` : undefined;
};

export const handler: Handler = async (event) => {
  const denied = checkAppKey(event.headers);
  if (denied) return denied;

  const id = event.queryStringParameters?.id;

  try {
    switch (event.httpMethod) {
      case "GET": {
        if (id) {
          const record = await airtableRequest(`/${id}`);
          return { statusCode: 200, body: JSON.stringify(toRecord(record)) };
        }
        const params = event.queryStringParameters ?? {};
        // `latest=N` returns only the N newest rows (by receipt_date) instead of everything.
        const latest = Number.parseInt(params.latest ?? "", 10);
        const records = await listAll(
          buildFilter(params),
          latest > 0,
          latest > 0 ? latest : undefined
        );
        return { statusCode: 200, body: JSON.stringify(records) };
      }

      case "POST": {
        const fields = JSON.parse(event.body || "{}");
        // Airtable refuses a record_type it hasn't seen unless `typecast` is on, which adds it to
        // the field's options. Only for "advance", so a typo elsewhere can't create an option.
        const typecast = fields.record_type === "advance";
        const record = await airtableRequest("", {
          method: "POST",
          body: JSON.stringify(typecast ? { fields, typecast } : { fields }),
        });
        return { statusCode: 201, body: JSON.stringify(toRecord(record)) };
      }

      case "PATCH": {
        if (!id) return { statusCode: 400, body: "Missing id" };
        const fields = JSON.parse(event.body || "{}");
        const record = await airtableRequest(`/${id}`, {
          method: "PATCH",
          body: JSON.stringify({ fields }),
        });
        return { statusCode: 200, body: JSON.stringify(toRecord(record)) };
      }

      case "DELETE": {
        if (!id) return { statusCode: 400, body: "Missing id" };
        await airtableRequest(`/${id}`, { method: "DELETE" });
        return { statusCode: 200, body: JSON.stringify({ success: true }) };
      }

      default:
        return { statusCode: 405, body: "Method not allowed" };
    }
  } catch (error) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }),
    };
  }
};
