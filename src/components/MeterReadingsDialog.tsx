import { useEffect, useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EbMeterReading } from "@/lib/api";

export interface MeterReadingEntry {
  consumerNumber: string;
  reading: number;
  previous: EbMeterReading | null;
}

interface MeterReadingsDialogProps {
  open: boolean;
  onClose: () => void;
  consumerNumbers: string[];
  readings: EbMeterReading[]; // all of your readings loaded so far, oldest first
  onSave: (date: string, entries: MeterReadingEntry[]) => Promise<void>;
}

const today = () => new Date().toISOString().split("T")[0];

// Your own reading of each EB meter, taken the same day you read the tenant meters.
// Meters you can't get to are simply left blank.
export const MeterReadingsDialog = ({ open, onClose, consumerNumbers, readings, onSave }: MeterReadingsDialogProps) => {
  const [date, setDate] = useState(today());
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setDate(today());
      setValues({});
    }
  }, [open]);

  // The reading just before the chosen date, to check the new one isn't lower.
  const previousFor = (consumerNumber: string) =>
    readings.filter((r) => r.consumerNumber === consumerNumber && r.date < date).pop() ?? null;

  const filled = consumerNumbers.filter((n) => values[n]?.trim());

  const handleSave = async () => {
    if (!date) {
      toast.error("Please pick the date you took the readings");
      return;
    }
    if (filled.length === 0) {
      toast.error("Enter a reading for at least one meter");
      return;
    }

    const entries: MeterReadingEntry[] = [];
    for (const consumerNumber of filled) {
      const reading = parseFloat(values[consumerNumber]);
      if (isNaN(reading) || reading < 0) {
        toast.error(`Please enter a valid reading for ${consumerNumber}`);
        return;
      }
      if (readings.some((r) => r.consumerNumber === consumerNumber && r.date === date)) {
        toast.error(`A reading for ${consumerNumber} is already saved for this date`);
        return;
      }
      const previous = previousFor(consumerNumber);
      if (previous && reading < previous.reading) {
        toast.error(
          `${consumerNumber}: ${reading} is lower than your reading of ${previous.reading} on ${format(new Date(previous.date), "dd MMM")}`
        );
        return;
      }
      entries.push({ consumerNumber, reading, previous });
    }

    setSaving(true);
    try {
      await onSave(date, entries);
      onClose();
    } catch {
      // onSave already told the user; keep the form open so nothing typed is lost.
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Record EB Meter Readings</DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-4">
          <div className="space-y-2">
            <Label htmlFor="meterReadingDate">Reading Date</Label>
            <Input id="meterReadingDate" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>

          <p className="text-xs text-muted-foreground">
            Take these on the same day you read the tenant meters. Leave a meter blank if you can't read it.
          </p>

          <div className="rounded-lg border divide-y">
            {consumerNumbers.map((consumerNumber) => {
              const previous = previousFor(consumerNumber);
              return (
                <div key={consumerNumber} className="grid grid-cols-[1fr_1fr] gap-3 p-3 items-center">
                  <div>
                    <p className="text-sm font-medium">{consumerNumber}</p>
                    <p className="text-xs text-muted-foreground">
                      {previous
                        ? `Last: ${previous.reading} on ${format(new Date(previous.date), "dd MMM")}`
                        : "No reading yet"}
                    </p>
                  </div>
                  <Input
                    aria-label={`Meter reading for ${consumerNumber}`}
                    type="number"
                    step="0.01"
                    placeholder="Reading"
                    value={values[consumerNumber] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [consumerNumber]: e.target.value }))}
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
            {saving ? "Saving..." : `Save Reading${filled.length > 1 ? "s" : ""}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
