import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { airtableRequest, listAll, toRecord } from "../lib/airtable.ts";
import { checkAppKey } from "../lib/auth.ts";
import { makeBills, rupees, todayInIndia } from "../lib/bills.ts";
import { CHANGEABLE, previewChange, saveChange } from "../lib/changes.ts";
import { computeEbReconciliation, computeEbRunningBalance, ebRoundKeyFor, prevMonthKeyOf, type ReconciliationInput } from "../../src/lib/ebRounds.ts";
import { previewEbRound, saveEbRound } from "../lib/ebRound.ts";
import { isPaid, whoOwes } from "../../src/lib/outstanding.ts";
import { type Bill, EB_RATE_PER_UNIT, monthOf, SHARED_METER, TENANTS } from "../../src/lib/billing.ts";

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
- EB bills come every two months, in odd months. A round is the bill month and the month before it: the November round is October and November. get_eb_rounds gives the same figures as "EB Reconciliation" in the app: what was paid to EB, what each tenant was charged, extra money collected, and the difference left. Look there before answering anything about a shortfall or "common billing".
- When the owner says the EB bill came or was paid, or gives main meter readings, record it with preview_eb_round and save_eb_round. Collect what is missing by asking, one meter at a time: units, amount and EB's reading from each bill; then EB's reading date and the date it was paid. The last 4 digits are enough for a meter. Do not preview until you have all three, unless the owner says there is no more. Then show one table with every bill, the total and round_after_this, read out each warning, and save after one yes. You only record: the owner pays EB.
- "difference" is after the collections already recorded. Part of it can come back by itself, because EB reads the meters some days after the owner; that part is given separately. Say both.
- To share out a shortfall, use split_amount and never your own sums. Which tenants, and equally or by units, is the owner's choice or a saved rule. If neither says, ask. Do not charge tenants for use that is not theirs.
- Money a tenant gives towards a shortfall is saved with preview_change as type eb_collection (tenant, total, date in the round it is for, paid_on), never only as a note. If you find such money kept as a note, offer to record it properly and then delete the note.
- If a tenant was asked for shortfall money but has not given it, save it the same way with paid_on null: the app then shows "Not received yet". When it comes, set paid_on and how. If the record says received but it was not, set paid_on to null. Do not only write that in the note.
- A bill paid short stays marked paid. Save what is left with preview_change as type balance_due: tenant, total (only the part still owed), date of that bill, paid_on null, and a short note. Not only as a note: the app cannot add up a note. When the rest comes, set paid_on and how on that record. If a bill's note says money is still owed and there is no balance_due for it, offer to record it.
- "Who still has to pay?" is still_to_collect in get_overview: unpaid bills, shortfall money asked for, and balances. It is the same list and the same sums as "Still to collect" at the bottom of the app's Receipts screen. Use its totals, never your own sums. Tell the owner about it when making the next bills. A bill that was paid but never marked is also in it: ask, then use mark_paid.
- When the owner says something worth remembering for later, offer to keep it with save_note.
- ${SHARED_METER.tenant} shares a meter with ${SHARED_METER.subTenant}. For ${SHARED_METER.tenant}, pass what the common meter shows; the tool adjusts it, so its bill shows another reading and far fewer units than the owner may expect. That is right, not a mistake: explain it to the owner from shared_meter in preview_bills, and never work out or offer another figure. In anything written for that tenant, use only the reading on the bill. Never mention the common meter or the subtraction.
- Never answer "I have no tool for that" when a record needs correcting or adding. Anything without its own tool goes through find_records (for the id), preview_change, then save_change after a yes: a bill's date, a reading, the rent, a discount, a payment date, an EB bill. Read out before, after and every warning.
- To undo a change, look it up in find_records (type change_log) and change the values back.
- You can read and change the records, but not what the app's screens show or do. When the owner wants that changed, or a tool is missing, say so plainly and offer to keep it with save_feature_request. Ask at most two short questions first, so that whoever builds it knows what to show, where, and what happened that made it necessary. Saving it does not build it: the owner has it built in Claude Code.
- After saving bills, give the receipt_link of each as a clickable link with the tenant's name. It opens that bill in the Sairam app, where "Share receipt" sends the picture on WhatsApp. When the owner asks for a bill or its link, always give receipt_link: get_overview has it for each last bill, find_records for older ones. You cannot make the picture yourself.
- Only two things need the Sairam app: deleting a bill, and the receipt picture.`;

type Row = {
  id: string; record_type: string; tenant_name?: string; receipt_date: string; received_date?: string | null;
  eb_reading_last_month?: number; eb_reading_this_month?: number; units_consumed?: number; eb_charges?: number;
  rent_amount?: number; total_amount?: number; payment_mode?: string | null; receipt_no?: string | null; consumer_number?: string;
};

const TENANT_NAMES = TENANTS.map((t) => t.name) as [string, ...string[]];
const RECORD_TYPES = ["receipt", "advance", "note", "eb_bill_paid", "eb_meter_reading", "eb_collection", "balance_due", "change_log", "feature_request"] as const;
const tenant = z.enum(TENANT_NAMES);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => new Date(`${d}T00:00:00Z`).toJSON()?.startsWith(d), "Not a real date");
const EVERYONE = "Everyone";

const rows = async (filter?: string) => (await listAll(filter)) as unknown as Row[];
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

// Opens one bill in the app, where its picture can be shared. Netlify sets URL to the site's address.
const receiptLink = (id: string) => `${process.env.URL ?? "https://sairamapp.netlify.app"}/?tab=receipts&receipt=${id}`;

const money = (n: number) => Math.round(n * 100) / 100;
const ebRounds = async () => computeEbReconciliation((await rows()) as unknown as ReconciliationInput[]);
type Round = Awaited<ReturnType<typeof ebRounds>>[number];

const describeRound = (r: Round, all: Round[]) => {
  const [year, month] = r.periodKey.split("-").map(Number);
  const before = prevMonthKeyOf(year, month);
  const [by, bm] = before.split("-").map(Number);
  const previous = all.find((x) => x.periodKey === prevMonthKeyOf(by, bm));
  return {
    round: r.periodKey, months: [before, r.periodKey],
    eb_bill_has_come: !r.isPending,
    eb_bills: r.bills.map((b) => ({ main_meter: b.consumerNumber, units: b.unitsConsumed, amount: b.amount, paid_on: b.paidDate })),
    charged_to_tenants: r.monthlyCharges.map((m) => ({ month: m.monthKey, units: m.unitsConsumed, amount: m.amount, tenants: m.tenants })),
    extra_collected: r.collections.map((c) => ({ id: c.id, tenant: c.tenantName, amount: c.amount, received: c.collectedDate ?? "not received yet", how: c.method, note: c.note })),
    ...(r.isPending ? { charged_so_far: money(r.totalCharged) } : {
      paid_to_eb: money(r.totalPaid), collected_in_all: money(r.totalCharged),
      difference: money(r.variance), // more than 0: the owner paid it
      units_not_charged: money(r.unitsBilled - r.unitsCharged),
      estimate_tenants_pay_next_round: money(r.carryForwardAmount),
      estimate_this_round_held_from_previous: money(previous?.carryForwardAmount ?? 0),
    }),
  };
};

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

// Why the shared tenant's bill shows a lower reading than the meter. Without this, Claude took the
// right figure for a mistake and offered a bill that also charged the other tenant's units.
const explainShared = (list: Bill[] = [], common?: number) => {
  const own = list.find((b) => b.tenant === SHARED_METER.tenant);
  if (!own || common === undefined) return undefined;
  const sub = list.find((b) => b.tenant === SHARED_METER.subTenant);
  const subReading = common - own.reading + SHARED_METER.offset;
  const moved = own.reading - own.lastReading;
  const subMoved = sub && sub.reading - sub.lastReading;
  return [
    `The figures are right. The common meter also counts everything ${SHARED_METER.subTenant} uses.`,
    subMoved !== undefined && `It moved ${moved + subMoved} units (${common - moved - subMoved} to ${common}). ${SHARED_METER.subTenant} used ${subMoved} of them and pays for them on its own bill, so ${moved} are left for ${SHARED_METER.tenant}.`,
    `The reading on the bill is ${common} - ${subReading} (${SHARED_METER.subTenant}) + ${SHARED_METER.offset} (fixed, to continue from the older bills) = ${own.reading}.`,
    `Do not subtract ${own.lastReading} from ${common}: they are not from the same series. For the owner only, never for the tenant.`,
  ].filter(Boolean).join(" ");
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

const meter = z.string().min(3).describe("Main meter (EB service number). The last 4 digits are enough.");
const ebRoundInput = {
  bills: z.array(z.object({
    meter, amount: z.number().positive().describe("Rupees on the bill"),
    units: z.number().nonnegative().optional().describe("Units on the bill. Can be left out if eb_reading is given and the last one is known."),
    eb_reading: z.number().positive().optional().describe("The meter reading printed on the bill. Ask for it: it also checks the units."),
  })).optional().describe("One per main meter"),
  bill_date: date.optional().describe("EB's reading date on the bill (not the payment date). Decides the round."),
  paid_on: date.optional().describe("When the owner paid EB"),
  my_readings: z.array(z.object({ meter, reading: z.number().nonnegative() })).optional().describe("What the owner read on the main meters"),
  my_readings_date: date.optional(),
};

const buildServer = () => {
  const server = new McpServer({ name: "sairam-rent", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool("get_overview", {
    title: "See the current state",
    description: "Tenants, rents, last readings, who still has to pay what, advances, main meters and all saved notes. Call this first.",
    annotations: READS,
  }, guarded(async () => {
    const all = (await rows("OR({record_type}='receipt',{record_type}='advance',{record_type}='note',{record_type}='eb_meter_reading',{record_type}='eb_collection',{record_type}='balance_due')")).sort(newestFirst);
    const of = (type: string) => all.filter((r) => r.record_type === type);
    const today = todayInIndia();
    const owed = whoOwes(all);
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
          last_bill: own[0] && { date: own[0].receipt_date, reading_on_bill: own[0].eb_reading_this_month, units: own[0].units_consumed, total: own[0].total_amount,
            paid_on: isPaid(own[0]) ? own[0].received_date : null, how: own[0].payment_mode, note: own[0].receipt_no, receipt_link: receiptLink(own[0].id) },
          billed_this_month: own.some((r) => monthOf(r.receipt_date) === monthOf(today)),
          notes_on_bills: own.filter((r) => r.receipt_no).slice(0, 6).map((r) => ({ id: r.id, date: r.receipt_date, note: r.receipt_no })),
        };
      }),
      still_to_collect: owed.map((o) => ({ tenant: o.tenant, total: o.total, for: o.items.map((i) => ({ id: i.id, type: i.kind, date: i.date, amount: i.amount, note: i.note })) })),
      advances: of("advance").map(asAdvance),
      main_meters: [...meters].map(([number, r]) => ({ number, reading: r.eb_reading_this_month, date: r.receipt_date })),
    });
  }));

  server.registerTool("find_records", {
    title: "Look up old records",
    description: "Past bills, advances, notes, EB payments, main meter readings, EB shortfall collections, balances of bills paid short, feature requests and the log of corrections. Newest first. Gives the id that preview_change needs.",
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
        if (r.record_type === "feature_request") return { type: r.record_type, id: r.id, date: r.receipt_date, text: r.receipt_no, built_on: r.received_date ?? null };
        if (r.record_type === "advance") return { type: "advance", id: r.id, ...asAdvance(r) };
        return {
          type: r.record_type, id: r.id, tenant: r.tenant_name, date: r.receipt_date, main_meter: r.consumer_number,
          last_reading: r.eb_reading_last_month, reading: r.eb_reading_this_month, units: r.units_consumed,
          eb: r.eb_charges, rent: r.rent_amount, total: r.total_amount, paid_on: isPaid(r) ? r.received_date : null,
          how: r.payment_mode, note: r.receipt_no, ...(r.record_type === "receipt" ? { receipt_link: receiptLink(r.id) } : {}),
        };
      }),
    });
  }));

  server.registerTool("get_eb_rounds", {
    title: "See the EB shortfall by round",
    description: "The app's EB Reconciliation: for each two-month round, EB bills paid, what tenants were charged, extra money collected and the difference left. Newest first.",
    inputSchema: { rounds: z.number().int().min(1).max(12).default(3) },
    annotations: READS,
  }, guarded(async ({ rounds: count }) => {
    const all = await ebRounds();
    return say({
      rounds: all.slice(0, count).map((r) => describeRound(r, all)),
      all_billed_rounds_together: (({ roundCount, totalPaid, totalCharged, extraCollected, variance }) => ({
        rounds: roundCount, paid_to_eb: money(totalPaid), collected_in_all: money(totalCharged), of_which_extra: money(extraCollected), difference: money(variance),
      }))(computeEbRunningBalance(all)),
    });
  }));

  server.registerTool("preview_eb_round", {
    title: "Work out an EB round (saves nothing)",
    description: "Checks the EB bills of the main meters, the owner's own readings of those meters, or both, and shows them with what the round then comes to. Saves nothing. Always do this before save_eb_round.",
    inputSchema: ebRoundInput,
    annotations: READS,
  }, guarded(async (input) => {
    const { fields, ...result } = { fields: [], ...(await previewEbRound(input)) };
    if (!result.ok || !result.round) return say(result, !result.ok);
    const all = [...(await rows()), ...fields.map((f, i) => ({ ...f, id: `new${i}` }))] as unknown as ReconciliationInput[];
    const after = computeEbReconciliation(all);
    const round = after.find((x) => x.periodKey === result.round);
    return say({ ...result, round_after_this: round && describeRound(round, after) });
  }));

  server.registerTool("save_eb_round", {
    title: "Save an EB round",
    description: "Saves the EB bills and readings just previewed, all together, after the owner agreed. Send the same input plus its check. It records a payment already made; it does not pay.",
    inputSchema: { ...ebRoundInput, check: z.string().describe("check from preview_eb_round") },
    annotations: WRITES,
  }, guarded(async ({ check, ...input }) => {
    const result = await saveEbRound(input, check);
    return say(result, !result.ok);
  }));

  server.registerTool("split_amount", {
    title: "Share out a shortfall (saves nothing)",
    description: "Splits an EB shortfall between tenants in whole rupees that add up exactly, and takes off what each already gave for that round. Saves nothing.",
    inputSchema: {
      round: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe("Bill month of the round, YYYY-MM"),
      tenants: z.array(tenant).min(1).describe("Only those who should pay"),
      by: z.enum(["equal", "units"]).describe("units = by what each was charged for in this round"),
      amount: z.number().positive().optional().describe("The whole amount to share, before anything was collected. Left out: the round's difference plus what was already collected."),
    },
    annotations: READS,
  }, guarded(async ({ round: month, tenants, by, amount }) => {
    const names = [...new Set(tenants)];
    const key = ebRoundKeyFor(`${month}-01`);
    const round = (await ebRounds()).find((r) => r.periodKey === key);
    if (!round) return say(`There is no EB round for ${key}.`, true);
    if (round.isPending && amount === undefined) return say(`The EB bill for ${key} has not come yet, so the shortfall is not known.`, true);
    const whole = Math.round(amount ?? round.variance + round.extraCollected);
    if (whole <= 0) return say(`There is no shortfall in ${key}.`, true);

    const unitsOf = (name: string) =>
      round.monthlyCharges.flatMap((m) => m.tenants).filter((t) => t.tenantName === name).reduce((sum, t) => sum + t.unitsConsumed, 0);
    const weights = names.map((name) => (by === "equal" ? 1 : unitsOf(name)));
    const all = weights.reduce((a, b) => a + b, 0);
    if (all <= 0) return say("These tenants were charged no units in this round, so it cannot be split by units.", true);
    // Round down, then hand the leftover rupees to the largest fractions, so the shares add up.
    const exact = weights.map((w) => (whole * w) / all);
    const shares = exact.map(Math.floor);
    const order = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    for (let left = whole - shares.reduce((a, b) => a + b, 0), i = 0; left > 0; left--, i++) shares[order[i][1]]++;

    return say({
      round: key, shared_out: whole, by,
      shares: names.map((name, i) => {
        const own = round.collections.filter((c) => c.tenantName === name);
        const given = own.filter((c) => c.collectedDate).reduce((sum, c) => sum + c.amount, 0);
        const asked = own.filter((c) => !c.collectedDate).reduce((sum, c) => sum + c.amount, 0);
        return { tenant: name, units: unitsOf(name), share: shares[i], already_given: given, asked_but_not_received: asked, still_to_give: money(shares[i] - given) };
      }),
      collected_from_others: round.collections.filter((c) => !names.includes(c.tenantName)).map((c) => ({ tenant: c.tenantName, amount: c.amount })),
    });
  }));

  server.registerTool("preview_bills", {
    title: "Work out bills (saves nothing)",
    description: "Turns meter readings into bills and shows them. Saves nothing. Always do this before save_bills.",
    inputSchema: billInput,
    annotations: READS,
  }, guarded(async (input) => {
    const result = await bills(input, false);
    return say({
      ...result, total_of_all_bills: result.bills?.reduce((sum, b) => sum + b.total, 0),
      shared_meter: explainShared(result.bills, input.readings.find((r) => r.tenant === SHARED_METER.tenant)?.reading),
    }, !result.ok);
  }));

  server.registerTool("save_bills", {
    title: "Save bills",
    description: "Saves the bills just previewed, after the owner agreed. Send the same input, plus the total that was shown.",
    inputSchema: { ...billInput, total_shown: z.number().describe("total_of_all_bills from preview_bills") },
    annotations: WRITES,
  }, guarded(async ({ total_shown, ...input }) => {
    const saved = await bills(input, true, total_shown);
    if (!saved.saved) return say(saved, true);
    const result = { ...saved, bills: saved.bills?.map((b) => ({ ...b, receipt_link: b.id && receiptLink(b.id) })) };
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
    title: "Forget a note or feature request",
    description: "Deletes one saved note or feature request for good. Use when a rule no longer holds; save the new rule as a new note.",
    inputSchema: { id: z.string().regex(/^rec\w+$/) },
    annotations: WRITES,
  }, guarded(async ({ id }) => {
    // Only ever these two: this must not be a way to delete a bill.
    const note = (await rows("OR({record_type}='note',{record_type}='feature_request')")).find((r) => r.id === id);
    if (!note) return say("There is no note or feature request with that id. Nothing was deleted.", true);
    await airtableRequest(`/${id}`, { method: "DELETE" });
    return say(`Deleted: ${note.receipt_no}`);
  }));

  server.registerTool("save_feature_request", {
    title: "Ask for a new feature in the app",
    description: "Keeps a wish for the Sairam app itself: something its screens should show or do, or a tool that is missing. It is built later in Claude Code. Look in find_records (type feature_request) first, so nothing is asked for twice.",
    inputSchema: {
      what: z.string().min(5).max(500).describe("What the app should show or do, in one or two sentences"),
      where: z.string().max(200).optional().describe("Which screen, if the owner said"),
      why: z.string().max(1000).optional().describe("What happened that made it necessary, with the real example"),
    },
    annotations: WRITES,
  }, guarded(async ({ what, where, why }) => {
    const text = [what, where && `Where: ${where}`, why && `Why: ${why}`].filter(Boolean).join("\n");
    await add({ record_type: "feature_request", receipt_date: todayInIndia(), tenant_name: EVERYONE, receipt_no: text });
    return say(`Saved the feature request. It is not built yet.\n${text}`);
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
