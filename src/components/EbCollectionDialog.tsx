import { useEffect, useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EbCollection } from "@/lib/api";

interface EbCollectionDialogProps {
  roundKey: string | null; // bill month YYYY-MM it counts towards; null = closed
  suggestedAmount: number | null; // the round's shortfall, if any
  tenantNames: string[]; // for suggestions; any name can be typed
  methods: string[]; // payment methods used before, for suggestions
  onClose: () => void;
  onSave: (collection: Omit<EbCollection, "id">) => Promise<void>;
}

const today = () => new Date().toISOString().split("T")[0];

// Records EB money collected from a tenant outside their regular receipts,
// counted towards one round's "Charged to Tenants".
export const EbCollectionDialog = ({ roundKey, suggestedAmount, tenantNames, methods, onClose, onSave }: EbCollectionDialogProps) => {
  const [tenantName, setTenantName] = useState("");
  const [amount, setAmount] = useState("");
  const [collectedDate, setCollectedDate] = useState("");
  const [method, setMethod] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!roundKey) return;
    setTenantName("");
    setAmount(suggestedAmount && suggestedAmount > 0 ? suggestedAmount.toFixed(2) : "");
    setCollectedDate(today());
    setMethod("");
    setNote("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundKey]);

  const handleSave = async () => {
    if (!roundKey) return;
    const value = parseFloat(amount);
    if (!tenantName.trim()) {
      toast.error("Who paid it? Enter the tenant's name");
      return;
    }
    if (isNaN(value) || value <= 0) {
      toast.error("Please enter the amount collected");
      return;
    }
    if (!collectedDate) {
      toast.error("Please enter when it was collected");
      return;
    }
    setSaving(true);
    try {
      await onSave({
        roundKey,
        tenantName: tenantName.trim(),
        amount: value,
        collectedDate,
        method: method.trim() || null,
        note: note.trim() || null,
      });
      onClose();
    } catch {
      // onSave already told the user; keep the form open so nothing typed is lost.
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={!!roundKey} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Extra EB Collection</DialogTitle>
          {roundKey && (
            <p className="text-sm text-muted-foreground">
              Money collected outside the regular receipts, counted towards the{" "}
              {format(new Date(`${roundKey}-01`), "MMMM yyyy")} round. Receipts aren't changed.
            </p>
          )}
        </DialogHeader>

        <div className="space-y-3 py-2">
          <div className="space-y-1">
            <Label htmlFor="collectionTenant">Collected from</Label>
            <Input
              id="collectionTenant"
              list="collectionTenantNames"
              placeholder="Tenant name"
              value={tenantName}
              onChange={(e) => setTenantName(e.target.value)}
            />
            <datalist id="collectionTenantNames">
              {tenantNames.map((n) => (
                <option key={n} value={n} />
              ))}
            </datalist>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="collectionAmount">Amount (₹)</Label>
              <Input id="collectionAmount" type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="collectionDate">Collected on</Label>
              <Input id="collectionDate" type="date" value={collectedDate} onChange={(e) => setCollectedDate(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="collectionMethod">How it was paid</Label>
            <Input
              id="collectionMethod"
              list="collectionMethods"
              placeholder="e.g. cash"
              value={method}
              onChange={(e) => setMethod(e.target.value)}
            />
            <datalist id="collectionMethods">
              {methods.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>
          <div className="space-y-1">
            <Label htmlFor="collectionNote">Note (optional)</Label>
            <Input id="collectionNote" placeholder="e.g. July EB shortfall" value={note} onChange={(e) => setNote(e.target.value)} />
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
