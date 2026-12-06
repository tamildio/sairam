import { useEffect, useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EbBillChange, EbMeterReading, EbRoundFormMeter, ebRoundMonths } from "@/lib/api";

interface EbRoundDialogProps {
  roundKey: string | null; // bill month YYYY-MM; null = closed
  meters: EbRoundFormMeter[]; // what's already saved for this round
  onClose: () => void;
  onSave: (bills: EbBillChange[]) => Promise<void>;
}

type Row = {
  ebReading: string;
  units: string;
  amount: string;
  unitsAuto: boolean; // units were worked out from EB's readings, not typed
};

const num = (v: string) => (v.trim() ? parseFloat(v) : null);
const yourReading = (r: EbMeterReading | null) =>
  r ? `${r.reading} (${format(new Date(r.date), "dd MMM")})` : "—";

// EB's side of a round: its bimonthly reading, the bill and the payment. Your own
// monthly readings come from My Meter Readings and are shown here for comparison.
export const EbRoundDialog = ({ roundKey, meters, onClose, onSave }: EbRoundDialogProps) => {
  const [ebDate, setEbDate] = useState("");
  const [paidDate, setPaidDate] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);

  const { firstKey, billKey } = roundKey ? ebRoundMonths(roundKey) : { firstKey: "", billKey: "" };
  const monthName = (key: string, pattern = "MMM") => (key ? format(new Date(`${key}-01`), pattern) : "");

  useEffect(() => {
    if (!roundKey) return;
    const saved = meters.find((m) => m.bill)?.bill;
    setEbDate(saved?.recordedDate ?? "");
    setPaidDate(saved?.paidDate ?? "");
    setRows(
      meters.map((m) => ({
        ebReading: m.bill?.ebReading != null ? String(m.bill.ebReading) : "",
        units: m.bill ? String(m.bill.unitsConsumed) : "",
        amount: m.bill ? String(m.bill.amount) : "",
        unitsAuto: false,
      }))
    );
    // Only re-fill when a round is opened, not on every re-render of its data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundKey]);

  const update = (index: number, field: "ebReading" | "units" | "amount", value: string) =>
    setRows((rs) =>
      rs.map((r, i) => {
        if (i !== index) return r;
        const next = { ...r, [field]: value };
        if (field === "units") next.unitsAuto = false;
        // Units = EB's reading now minus EB's reading on the previous bill, if we know it.
        const last = meters[index]?.lastEbReading;
        const eb = num(next.ebReading);
        if (field === "ebReading" && last != null && eb !== null && eb > last && (r.units === "" || r.unitsAuto)) {
          next.units = String(eb - last);
          next.unitsAuto = true;
        }
        return next;
      })
    );

  const handleSave = async () => {
    const changes: EbBillChange[] = [];
    for (let i = 0; i < meters.length; i++) {
      const m = meters[i];
      const r = rows[i];
      const n = m.consumerNumber;
      if (!(r.ebReading.trim() || r.units.trim() || r.amount.trim())) continue;

      const units = num(r.units);
      const amount = num(r.amount);
      const ebReading = num(r.ebReading);
      if (units === null || amount === null || isNaN(units) || isNaN(amount) || units < 0 || amount < 0) {
        toast.error(`Please enter the units and amount from the ${n} bill`);
        return;
      }
      if (!ebDate || ebDate.slice(0, 7) !== billKey) {
        toast.error(`EB's reading date should be in ${monthName(billKey, "MMMM yyyy")}`);
        return;
      }
      if (!paidDate) {
        toast.error("Add the payment date. You can come back once the bill is paid.");
        return;
      }
      if (ebReading !== null) {
        if (isNaN(ebReading) || ebReading <= units) {
          toast.error(`EB's reading for ${n} should be the meter reading on the bill, larger than the units`);
          return;
        }
        const mine = m.billReading;
        if (mine && mine.date <= ebDate && ebReading < mine.reading) {
          toast.error(`${n}: EB's reading (${ebReading}) is lower than your reading of ${mine.reading} on ${format(new Date(mine.date), "dd MMM")}`);
          return;
        }
      }
      changes.push({ consumerNumber: n, existingId: m.bill?.id ?? null, recordedDate: ebDate, paidDate, unitsConsumed: units, amount, ebReading });
    }

    if (changes.length === 0) {
      toast.error("Enter at least one bill");
      return;
    }
    setSaving(true);
    try {
      await onSave(changes);
      onClose();
    } catch {
      // onSave already told the user; keep the form open so nothing typed is lost.
    } finally {
      setSaving(false);
    }
  };

  // Units used between your bill-month reading and EB's, per meter.
  const carryForward = rows.map((r, i) => {
    const mine = meters[i]?.billReading;
    const eb = num(r.ebReading);
    if (!mine || eb === null || isNaN(eb)) return null;
    const units = num(r.units);
    const amount = num(r.amount);
    const rate = units && amount ? amount / units : null;
    return { units: eb - mine.reading, amount: rate !== null ? (eb - mine.reading) * rate : null };
  });
  const totalCarry = carryForward.reduce((s, c) => s + (c?.units ?? 0), 0);
  const totalCarryAmount = carryForward.reduce((s, c) => s + (c?.amount ?? 0), 0);

  return (
    <Dialog open={!!roundKey} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>EB Round • {monthName(billKey, "MMMM yyyy")}</DialogTitle>
          {roundKey && (
            <p className="text-sm text-muted-foreground">
              EB's bimonthly reading and bill for {monthName(firstKey, "MMMM")} + {monthName(billKey, "MMMM")}. Your own
              readings come from My Meter Readings.
            </p>
          )}
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="ebDate" className="text-xs text-muted-foreground">EB reading date</Label>
              <Input id="ebDate" type="date" value={ebDate} onChange={(e) => setEbDate(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="paidDate" className="text-xs text-muted-foreground">Payment date</Label>
              <Input id="paidDate" type="date" value={paidDate} onChange={(e) => setPaidDate(e.target.value)} />
            </div>
          </div>

          <div className="rounded-lg border divide-y">
            <div className="grid grid-cols-3 gap-2 px-3 py-2 text-[11px] uppercase tracking-wide text-muted-foreground">
              <span>EB's reading</span>
              <span>Units</span>
              <span>Amount ₹</span>
            </div>
            {meters.map((m, i) => (
              <div key={m.consumerNumber} className="p-3 space-y-2">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="text-sm font-medium">{m.consumerNumber}</p>
                  <p className="text-xs text-muted-foreground text-right">
                    Yours: {monthName(firstKey)} {yourReading(m.firstReading)} • {monthName(billKey)} {yourReading(m.billReading)}
                  </p>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <Input
                    aria-label={`EB's reading for ${m.consumerNumber}`}
                    type="number"
                    step="0.01"
                    placeholder="Reading"
                    value={rows[i]?.ebReading ?? ""}
                    onChange={(e) => update(i, "ebReading", e.target.value)}
                  />
                  <Input
                    aria-label={`Units for ${m.consumerNumber}`}
                    type="number"
                    step="0.01"
                    placeholder="Units"
                    value={rows[i]?.units ?? ""}
                    onChange={(e) => update(i, "units", e.target.value)}
                  />
                  <Input
                    aria-label={`Amount for ${m.consumerNumber}`}
                    type="number"
                    step="0.01"
                    placeholder="₹"
                    value={rows[i]?.amount ?? ""}
                    onChange={(e) => update(i, "amount", e.target.value)}
                  />
                </div>
                {rows[i]?.unitsAuto && (
                  <p className="text-xs text-muted-foreground">
                    Units worked out from EB's last reading ({m.lastEbReading}). Change them if the bill says otherwise.
                  </p>
                )}
                {carryForward[i] && (
                  <p className="text-xs text-blue-700">
                    {carryForward[i]!.units.toFixed(0)} units used after your {monthName(billKey)} reading
                    {carryForward[i]!.amount !== null ? ` (≈₹${carryForward[i]!.amount!.toFixed(0)})` : ""}
                  </p>
                )}
              </div>
            ))}
          </div>

          {carryForward.some((c) => c) && (
            <p className="text-sm text-blue-700">
              In total {totalCarry.toFixed(0)} units (≈₹{totalCarryAmount.toFixed(0)}) were used after your readings.
              Tenants pay for these next round.
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
