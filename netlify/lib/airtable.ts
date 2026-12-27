// Server-side access to the single Airtable table. Keeps the Personal Access Token out of
// the browser; only Netlify functions import this.
const AIRTABLE_API_URL = "https://api.airtable.com/v0";

export const airtableRequest = async (path: string, init: RequestInit = {}) => {
  const pat = process.env.AIRTABLE_PAT;
  const baseId = process.env.AIRTABLE_BASE_ID;
  const table = process.env.AIRTABLE_TABLE_NAME || "RentReceipts";

  if (!pat || !baseId) {
    throw new Error("Missing AIRTABLE_PAT or AIRTABLE_BASE_ID environment variables");
  }

  const res = await fetch(`${AIRTABLE_API_URL}/${baseId}/${encodeURIComponent(table)}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${pat}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });

  const body = await res.json();
  if (!res.ok) {
    throw new Error(body?.error?.message || `Airtable request failed (${res.status})`);
  }
  return body;
};

export const toRecord = (r: { id: string; fields: Record<string, unknown>; createdTime: string }) => ({
  id: r.id,
  created_at: r.createdTime,
  ...r.fields,
});

// Fetches matching rows, following Airtable's 100-record pagination.
export const listAll = async (filterByFormula?: string, newestFirst = false, maxRecords?: number) => {
  const records: ReturnType<typeof toRecord>[] = [];
  let offset: string | undefined;
  do {
    const query = new URLSearchParams();
    if (filterByFormula) query.set("filterByFormula", filterByFormula);
    if (newestFirst) {
      query.set("sort[0][field]", "receipt_date");
      query.set("sort[0][direction]", "desc");
    }
    if (maxRecords) query.set("maxRecords", String(maxRecords));
    if (offset) query.set("offset", offset);
    const qs = query.toString();
    const page = await airtableRequest(qs ? `?${qs}` : "");
    records.push(...page.records.map(toRecord));
    offset = page.offset;
  } while (offset);
  return records;
};
