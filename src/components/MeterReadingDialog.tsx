import { useEffect, useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EbMeterReading, EbReadingChange } from "@/lib/api";

interface MeterReadingDialogProps {
  initialDate: string | null; // YYYY-MM-DD to open on; null = closed
  consumerNumbers: string[];
  readings: EbMeterReading[]; // all of your readings loaded, oldest first
  onClose: () => void;
  onSave: (changes: EbReadingChange[]) => Promise<void>;
}

const fmt = (date: string, pattern: string) => format(new Date(date), pattern);

// Your monthly reading of each EB meter, for this month or any past month.
// Picking a month that already has readings edits them.
export const MeterReadingDialog = ({ initialDate, consumerNumbers, readings, onClose, onSave }: MeterReadingDialogProps) => {
  const [date, setDate] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const monthKey = date.slice(0, 7);
  // The month's saved reading for each meter (its latest, if there are several).
  const existingFor = (n: string) =>
    readings.filter((r) => r.consumerNumber === n && r.date.slice(0, 7) === monthKey).pop() ?? null;
  const hasExisting = consumerNumbers.some((n) => existingFor(n));

  useEffect(() => {
    if (initialDate) setDate(initialDate);
  }, [initialDate]);

  // Fill the boxes with what's saved whenever a different month is picked.
  useEffect(() => {
    if (!initialDate || !monthKey) return;
    const next: Record<string, string> = {};
    consumerNumbers.forEach((n) => {
      const e = existingFor(n);
      next[n] = e ? String(e.reading) : "";
    });
    setValues(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthKey, initialDate]);

  const handleSave = async () => {
    if (!date) {
      toast.error("Please pick the date you took the readings");
      return;
    }
    const changes: EbReadingChange[] = [];
    for (const n of consumerNumbers) {
      const existing = existingFor(n);
      const raw = values[n]?.trim() ?? "";
      if (!raw) {
        if (existing) changes.push({ consumerNumber: n, existing, date: existing.date, reading: null, previousReading: null });
        continue;
      }
      const reading = parseFloat(raw);
      if (isNaN(reading) || reading < 0) {
        toast.error(`Please enter a valid reading for ${n}`);
        return;
      }
      const others = readings.filter((r) => r.consumerNumber === n && r.id !== existing?.id);
      if (others.some((r) => r.date === date)) {
        toast.error(`${n} already has a reading on ${fmt(date, "dd MMM yyyy")}`);
        return;
      }
      const before = others.filter((r) => r.date < date).pop();
      const after = others.find((r) => r.date > date);
      if (before && reading < before.reading) {
        toast.error(`${n}: ${reading} is lower than your reading of ${before.reading} on ${fmt(before.date, "dd MMM yyyy")}`);
        return;
      }
      if (after && reading > after.reading) {
        toast.error(`${n}: ${reading} is higher than your later reading of ${after.reading} on ${fmt(after.date, "dd MMM yyyy")}`);
        return;
      }
      if (!existing || existing.reading !== reading || existing.date !== date) {
        changes.push({ consumerNumber: n, existing, date, reading, previousReading: before?.reading ?? null });
      }
    }
    if (changes.length === 0) {
      toast.error("Nothing to save yet");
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

  return (
    <Dialog open={!!initialDate} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>My Meter Reading</DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="meterReadingDate">Reading date</Label>
            <Input id="meterReadingDate" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            <p className="text-xs text-muted-foreground">
              {hasExisting
                ? `You're editing your ${fmt(`${monthKey}-01`, "MMMM yyyy")} readings. Clear a box to remove that reading.`
                : "Any month works, including past ones. Leave a meter blank if you can't read it."}
            </p>
          </div>

          <div className="rounded-lg border divide-y">
            {consumerNumbers.map((n) => {
              const others = readings.filter((r) => r.consumerNumber === n && r.id !== existingFor(n)?.id);
              const before = others.filter((r) => r.date < date).pop();
              const after = others.find((r) => r.date > date);
              return (
                <div key={n} className="grid grid-cols-[1fr_1fr] gap-3 p-3 items-center">
                  <div>
                    <p className="text-sm font-medium">{n}</p>
                    <p className="text-xs text-muted-foreground">
                      {before ? `Before: ${before.reading} on ${fmt(before.date, "dd MMM")}` : "No earlier reading"}
                    </p>
                    {after && (
                      <p className="text-xs text-muted-foreground">Next: {after.reading} on {fmt(after.date, "dd MMM")}</p>
                    )}
                  </div>
                  <Input
                    aria-label={`Reading for ${n}`}
                    type="number"
                    step="0.01"
                    placeholder="Reading"
                    value={values[n] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [n]: e.target.value }))}
                  />
                </div>
              );
            })}
          </div>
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
