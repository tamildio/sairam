import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { airtableRequest, listAll, toRecord } from "../lib/airtable.ts";
import { checkAppKey } from "../lib/auth.ts";
import { makeBills, rupees, todayInIndia } from "../lib/bills.ts";
import { CHANGEABLE, previewChange, saveChange } from "../lib/changes.ts";
import { EB_RATE_PER_UNIT, monthOf, SHARED_METER, TENANTS } from "../../src/lib/billing.ts";

// Lets the Claude app work with the rent records: a remote MCP server ("custom connector").
// Claude understands what was said; the sums are always done by our own code.
//
// In Claude: Add custom connector, URL https://<site>/api/mcp, sign-in method "API key",
// sent as "Authorization: Bearer". The key is APP_KEY.

const INSTRUCTIONS = `Rent and electricity (EB) records of a small family house in India. The owner usually speaks Tamil: answer in simple spoken Tamil, in short sentences.

- Start with get_overview. It holds the owner's saved notes: standing rules and things to remember. Follow them, and mention any that affects what is being done.
- Never work out bill amounts yourself. Use preview_bills, read the result out, and call save_bills only after the owner clearly agrees (for example "சரி"). Do the same before any other tool that saves: say what will be saved, then wait for a yes.
- Speech can be misheard. Read names and numbers back. If a name or number is unclear, ask.
- If this month is different ("the meters got mixed, take 20 units off"), use unit_adjustments and give the reason; it is kept as a note.
- When the owner says something worth remembering for later, offer to keep it with save_note.
- ${SHARED_METER.tenant} shares a meter with ${SHARED_METER.subTenant}. For ${SHARED_METER.tenant}, pass what the common meter shows; the tool adjusts it. In anything written for that tenant, use only the reading on the bill. Never mention the common meter or the subtraction.
- Never answer "I have no tool for that" when a record needs correcting or adding. Anything without its own tool goes through find_records (for the id), preview_change, then save_change after a yes: a bill's date, a reading, the rent, a discount, a payment date, an EB bill. Read out before, after and every warning.
- To undo a change, look it up in find_records (type change_log) and change the values back.
- Only two things need the Sairam app: deleting a bill, and the receipt picture.`;

type Row = {
  id: string; record_type: string; tenant_name?: string; receipt_date: string; received_date?: string | null;
  eb_reading_last_month?: number; eb_reading_this_month?: number; units_consumed?: number; eb_charges?: number;
  rent_amount?: number; total_amount?: number; payment_mode?: string | null; receipt_no?: string | null; consumer_number?: string;
};

const TENANT_NAMES = TENANTS.map((t) => t.name) as [string, ...string[]];
const RECORD_TYPES = ["receipt", "advance", "note", "eb_bill_paid", "eb_meter_reading", "eb_collection", "change_log"] as const;
const tenant = z.enum(TENANT_NAMES);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => new Date(`${d}T00:00:00Z`).toJSON()?.startsWith(d), "Not a real date");
const EVERYONE = "Everyone";

const rows = async (filter?: string) => (await listAll(filter)) as unknown as Row[];
const isPaid = (r: Row) => Boolean(r.received_date) && r.received_date !== "1970-01-01"; // the app's own rule
const newestFirst = (a: Row, b: Row) => b.receipt_date.localeCompare(a.receipt_date);

const asNote = (r: Row) => ({ id: r.id, date: r.receipt_date, about: r.tenant_name, text: r.receipt_no });
const asAdvance = (r: Row) => ({ tenant: r.tenant_name, date: r.receipt_date, amount: r.total_amount, how: r.payment_mode, note: r.receipt_no });

// `typecast` lets Airtable add a record type it hasn't seen before (advance, note).
const add = async (fields: Record<string, unknown>) =>
  toRecord(
    await airtableRequest("", {
      method: "POST",
      body: JSON.stringify({
        fields: {
          eb_reading_last_month: 0, eb_reading_this_month: 0, units_consumed: 0, eb_rate_per_unit: 0,
          eb_charges: 0, rent_amount: 0, total_amount: 0, include_in_eb_used: false, ...fields,
        },
        typecast: true,
      }),
    })
  );
const addNote = (text: string, about = EVERYONE, on = todayInIndia()) =>
  add({ record_type: "note", receipt_date: on, tenant_name: about, receipt_no: text });

const say = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
  isError,
});
// An unexpected failure must never sound like success.
const guarded = <A extends unknown[]>(run: (...args: A) => Promise<ReturnType<typeof say>>) => async (...args: A) => {
  try {
    return await run(...args);
  } catch (error) {
    console.error("mcp tool failed:", error);
    return say(`This did not finish: ${error instanceof Error ? error.message : "unknown error"}. Check the records before trying again.`, true);
  }
};

const READS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }; // so Claude asks first

const billInput = {
  readings: z.array(z.object({ tenant, reading: z.number().nonnegative() })).min(1)
    .describe(`What each meter shows. For ${SHARED_METER.tenant}, the common meter.`),
  date: date.optional().describe("Bill date, YYYY-MM-DD. Today in India if left out."),
  unit_adjustments: z.array(z.object({ tenant, units: z.number(), reason: z.string().min(3) })).optional()
    .describe("Only when this month needs it: units to add, or take off if negative."),
};
type BillInput = {
  readings: { tenant: string; reading: number }[]; date?: string;
  unit_adjustments?: { tenant: string; units: number; reason: string }[];
};
const repeated = (list: { tenant: string }[] = []) => list.find((x, i) => list.findIndex((y) => y.tenant === x.tenant) !== i)?.tenant;
const bills = async (input: BillInput, confirm: boolean, expectedTotal?: number) => {
  const twice = repeated(input.readings) ?? repeated(input.unit_adjustments);
  if (twice) return { ok: false, message: `${twice} was given twice.` };
  return makeBills({
    readings: Object.fromEntries(input.readings.map((r) => [r.tenant, r.reading])),
    unitAdjustments: Object.fromEntries((input.unit_adjustments ?? []).map((a) => [a.tenant, a.units])),
    date: input.date ?? todayInIndia(), confirm, expectedTotal,
  });
};

const amount = z.number().nonnegative().optional();
const changeInput = {
  id: z.string().regex(/^rec\w+$/).optional().describe("The record to correct, from find_records. Leave out to add a new record."),
  type: z.enum(CHANGEABLE).optional().describe("Only for a new record."),
  set: z.object({
    tenant: z.string().min(2).optional(), date: date.optional().describe("Bill date, or the date the record is about"),
    last_reading: amount, reading: amount, units: amount, rate: amount, eb: amount, rent: amount, total: amount,
    paid_on: date.nullable().optional().describe("null = not paid"),
    how: z.string().nullable().optional().describe("Cash, GPay..."), note: z.string().max(2000).nullable().optional(),
    main_meter: z.string().optional().describe("EB service number"),
  }).strict().describe("Only what should be different. On a bill, units, EB and total are worked out again by themselves."),
};

const buildServer = () => {
  const server = new McpServer({ name: "sairam-rent", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool("get_overview", {
    title: "See the current state",
    description: "Tenants, rents, last readings, unpaid bills, advances, main meters and all saved notes. Call this first.",
    annotations: READS,
  }, guarded(async () => {
    const all = (await rows("OR({record_type}='receipt',{record_type}='advance',{record_type}='note',{record_type}='eb_meter_reading')")).sort(newestFirst);
    const of = (type: string) => all.filter((r) => r.record_type === type);
    const today = todayInIndia();
    const meters = new Map<string, Row>();
    for (const r of of("eb_meter_reading")) if (r.consumer_number && !meters.has(r.consumer_number)) meters.set(r.consumer_number, r);
    return say({
      today,
      rupees_per_unit: EB_RATE_PER_UNIT,
      notes: of("note").map(asNote),
      tenants: TENANTS.map((t) => {
        const own = of("receipt").filter((r) => r.tenant_name === t.name);
        return {
          name: t.name, rent: t.rent,
          last_bill: own[0] && { date: own[0].receipt_date, reading_on_bill: own[0].eb_reading_this_month, units: own[0].units_consumed, total: own[0].total_amount },
          billed_this_month: own.some((r) => monthOf(r.receipt_date) === monthOf(today)),
          not_marked_paid: own.filter((r) => !isPaid(r)).slice(0, 12).map((r) => ({ date: r.receipt_date, total: r.total_amount })),
        };
      }),
      advances: of("advance").map(asAdvance),
      main_meters: [...meters].map(([number, r]) => ({ number, reading: r.eb_reading_this_month, date: r.receipt_date })),
    });
  }));

  server.registerTool("find_records", {
    title: "Look up old records",
    description: "Past bills, advances, notes, EB payments, main meter readings, EB shortfall collections and the log of corrections. Newest first. Gives the id that preview_change needs.",
    inputSchema: {
      types: z.array(z.enum(RECORD_TYPES)).min(1),
      tenant: z.string().optional().describe("Exact name. Leave out for everyone."),
      since: date.optional(), until: date.optional(),
    },
    annotations: READS,
  }, guarded(async ({ types, tenant: name, since, until }) => {
    const found = (await rows(`OR(${types.map((t) => `{record_type}='${t}'`).join(",")})`))
      .filter((r) => (!name || r.tenant_name === name) && (!since || r.receipt_date >= since) && (!until || r.receipt_date <= until))
      .sort(newestFirst);
    const LIMIT = 150;
    return say({
      found: found.length, shown: Math.min(found.length, LIMIT),
      records: found.slice(0, LIMIT).map((r) => {
        if (r.record_type === "note") return { type: "note", ...asNote(r) };
        if (r.record_type === "advance") return { type: "advance", id: r.id, ...asAdvance(r) };
        return {
          type: r.record_type, id: r.id, tenant: r.tenant_name, date: r.receipt_date, main_meter: r.consumer_number,
          last_reading: r.eb_reading_last_month, reading: r.eb_reading_this_month, units: r.units_consumed,
          eb: r.eb_charges, rent: r.rent_amount, total: r.total_amount, paid_on: isPaid(r) ? r.received_date : null,
          how: r.payment_mode, note: r.receipt_no,
        };
      }),
    });
  }));

  server.registerTool("preview_bills", {
    title: "Work out bills (saves nothing)",
    description: "Turns meter readings into bills and shows them. Saves nothing. Always do this before save_bills.",
    inputSchema: billInput,
    annotations: READS,
  }, guarded(async (input) => {
    const result = await bills(input, false);
    return say({ ...result, total_of_all_bills: result.bills?.reduce((sum, b) => sum + b.total, 0) }, !result.ok);
  }));

  server.registerTool("save_bills", {
    title: "Save bills",
    description: "Saves the bills just previewed, after the owner agreed. Send the same input, plus the total that was shown.",
    inputSchema: { ...billInput, total_shown: z.number().describe("total_of_all_bills from preview_bills") },
    annotations: WRITES,
  }, guarded(async ({ total_shown, ...input }) => {
    const result = await bills(input, true, total_shown);
    if (!result.saved) return say(result, true);
    try {
      for (const a of input.unit_adjustments ?? []) {
        await addNote(`Bill of ${input.date ?? todayInIndia()}: ${a.units > 0 ? "+" : ""}${a.units} units. ${a.reason}`, a.tenant, input.date);
      }
    } catch (error) {
      console.error("adjustment note failed:", error);
      return say({ ...result, message: `${result.message}\nThe bills are saved, but the reason for the adjustment is not. Save it with save_note.` });
    }
    return say(result);
  }));

  server.registerTool("preview_change", {
    title: "Show a correction (saves nothing)",
    description: "Shows before and after for a correction to any record, or for a new record. Saves nothing. Use it for anything that has no tool of its own.",
    inputSchema: changeInput,
    annotations: READS,
  }, guarded(async (input) => {
    const result = await previewChange(input);
    return say(result, !result.ok);
  }));

  server.registerTool("save_change", {
    title: "Save a correction",
    description: "Saves the change just previewed, after the owner agreed. Send the same input plus its check. The old values are kept in the change log.",
    inputSchema: { ...changeInput, check: z.string().describe("check from preview_change") },
    annotations: WRITES,
  }, guarded(async ({ check, ...input }) => {
    const result = await saveChange(input, check);
    return say(result, !result.ok);
  }));

  server.registerTool("mark_paid", {
    title: "Mark a bill as paid",
    description: "Records that a tenant paid the bill of one month.",
    inputSchema: {
      tenant, bill_month: z.string().regex(/^\d{4}-\d{2}$/).describe("YYYY-MM"),
      paid_on: date.optional(), how: z.string().optional().describe("Cash, GPay..."),
    },
    annotations: WRITES,
  }, guarded(async ({ tenant: name, bill_month, paid_on, how }) => {
    const own = (await rows("{record_type}='receipt'")).filter((r) => r.tenant_name === name && monthOf(r.receipt_date) === bill_month);
    if (own.length !== 1) return say(`${name} has ${own.length} bills in ${bill_month}. Nothing was changed.`, true);
    if (isPaid(own[0])) return say(`${name}'s bill of ${bill_month} was already marked paid on ${own[0].received_date}. Nothing was changed.`, true);
    const received_date = paid_on ?? todayInIndia();
    await airtableRequest(`/${own[0].id}`, { method: "PATCH", body: JSON.stringify({ fields: { received_date, ...(how ? { payment_mode: how } : {}) } }) });
    return say(`Saved: ${name} paid ${rupees(own[0].total_amount ?? 0)} for ${bill_month} on ${received_date}.`);
  }));

  server.registerTool("record_advance", {
    title: "Record an advance",
    description: "Records an advance (deposit) a tenant gave.",
    inputSchema: {
      tenant: z.string().min(2).describe("Use the exact name from get_overview for a current tenant."),
      amount: z.number().positive(), paid_on: date, how: z.string().optional(), note: z.string().optional(),
    },
    annotations: WRITES,
  }, guarded(async ({ tenant: name, amount, paid_on, how, note }) => {
    const same = (await rows("{record_type}='advance'")).some((r) => r.tenant_name === name && r.total_amount === amount && r.receipt_date === paid_on);
    if (same) return say(`This advance is already recorded: ${name}, ${rupees(amount)}, ${paid_on}. Nothing was added.`, true);
    await add({ record_type: "advance", tenant_name: name, receipt_date: paid_on, total_amount: amount, payment_mode: how ?? null, receipt_no: note ?? null });
    return say(`Saved: ${name} gave an advance of ${rupees(amount)} on ${paid_on}.`);
  }));

  server.registerTool("save_note", {
    title: "Remember something",
    description: "Keeps a rule or fact for good, in the owner's words. get_overview shows every note.",
    inputSchema: { text: z.string().min(3).max(2000), about: z.string().optional().describe("Tenant name, if it is about one tenant") },
    annotations: WRITES,
  }, guarded(async ({ text, about }) => {
    await addNote(text, about);
    return say(`Saved the note: ${text}`);
  }));

  server.registerTool("delete_note", {
    title: "Forget a note",
    description: "Deletes one saved note for good. Use when a rule no longer holds; save the new rule as a new note.",
    inputSchema: { id: z.string().regex(/^rec\w+$/) },
    annotations: WRITES,
  }, guarded(async ({ id }) => {
    // Only ever a note: this must not be a way to delete a bill.
    const note = (await rows("{record_type}='note'")).find((r) => r.id === id);
    if (!note) return say("There is no note with that id. Nothing was deleted.", true);
    await airtableRequest(`/${id}`, { method: "DELETE" });
    return say(`Deleted the note: ${note.receipt_no}`);
  }));

  return server;
};

export default async (req: Request) => {
  const key = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? req.headers.get("x-api-key") ?? undefined;
  const denied = checkAppKey({ "x-app-key": key });
  if (denied) return new Response(denied.body, { status: denied.statusCode, headers: { "Content-Type": "application/json" } });
  // Nothing is kept between calls, so there is no stream to open (GET) or session to end (DELETE).
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await buildServer().connect(transport);
  return transport.handleRequest(req);
};
