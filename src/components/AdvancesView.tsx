import { useEffect, useState } from "react";
import { format } from "date-fns";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Advance, createAdvance, deleteReceipt, fetchAdvances } from "@/lib/api";
import { TENANTS } from "@/lib/billing";

const emptyForm = () => ({ tenantName: "", amount: "", date: format(new Date(), "yyyy-MM-dd"), method: "", note: "" });

// Who paid an advance, how much and when. Kept after a tenant leaves, so the amount to
// return is still known years later.
export const AdvancesView = ({ onBack }: { onBack: () => void }) => {
  const [advances, setAdvances] = useState<Advance[] | null>(null); // null = not loaded
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [toDelete, setToDelete] = useState<Advance | null>(null);

  const load = async () => {
    setFailed(false);
    try {
      setAdvances(await fetchAdvances());
    } catch {
      setFailed(true);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const set = (field: keyof ReturnType<typeof emptyForm>) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [field]: e.target.value }));

  const handleSave = async () => {
    const amount = Number(form.amount);
    if (!form.tenantName.trim()) return void toast.error("Who paid it? Enter the tenant's name");
    if (!(amount > 0)) return void toast.error("Please enter the advance amount");
    if (!form.date) return void toast.error("Please enter the date it was paid");

    setSaving(true);
    try {
      await createAdvance({
        tenantName: form.tenantName.trim(),
        amount,
        date: form.date,
        method: form.method.trim() || null,
        note: form.note.trim() || null,
      });
      toast.success("Advance saved");
      setAdding(false);
      load();
    } catch (error) {
      // Keep the form open so nothing typed is lost.
      toast.error(`Couldn't save the advance: ${error instanceof Error ? error.message : "unknown error"}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!toDelete) return;
    try {
      await deleteReceipt(toDelete.id);
      toast.success("Advance deleted");
      load();
    } catch {
      toast.error("Failed to delete the advance");
    } finally {
      setToDelete(null);
    }
  };

  return (
    <div className="space-y-4">
      <Button onClick={onBack} variant="outline" className="w-full">
        <ArrowLeft className="mr-2 h-4 w-4" />
        Back to Receipts
      </Button>

      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Advances</h2>
        <Button
          size="sm"
          onClick={() => {
            setForm(emptyForm());
            setAdding(true);
          }}
        >
          <Plus className="mr-1 h-4 w-4" />
          Add advance
        </Button>
      </div>

      {failed ? (
        <Card className="p-6 text-center space-y-3">
          <p className="text-muted-foreground">Couldn't load the advances.</p>
          <Button variant="outline" onClick={load}>
            Try again
          </Button>
        </Card>
      ) : !advances ? (
        <Card className="p-6 text-center text-muted-foreground">Loading advances...</Card>
      ) : advances.length === 0 ? (
        <Card className="p-6 text-center text-muted-foreground">
          No advances saved yet. Add one when a tenant pays it.
        </Card>
      ) : (
        <Card className="divide-y">
          {advances.map((a) => (
            <div key={a.id} className="flex items-center gap-3 p-4">
              <div className="min-w-0 flex-1">
                <p className="font-medium">{a.tenantName}</p>
                <p className="text-sm text-muted-foreground">
                  {format(new Date(a.date), "dd MMM yyyy")}
                  {a.method && ` · ${a.method}`}
                </p>
                {a.note && <p className="text-sm text-muted-foreground break-words">{a.note}</p>}
              </div>
              <p className="font-semibold">₹{a.amount.toLocaleString("en-IN")}</p>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Delete ${a.tenantName}'s advance`}
                onClick={() => setToDelete(a)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
        </Card>
      )}

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Add advance</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1">
              <Label htmlFor="advanceTenant">Paid by</Label>
              <Input
                id="advanceTenant"
                list="advanceTenantNames"
                placeholder="Tenant name"
                value={form.tenantName}
                onChange={set("tenantName")}
              />
              <datalist id="advanceTenantNames">
                {TENANTS.map((t) => (
                  <option key={t.name} value={t.name} />
                ))}
              </datalist>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="advanceAmount">Amount (₹)</Label>
                <Input id="advanceAmount" type="number" value={form.amount} onChange={set("amount")} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="advanceDate">Paid on</Label>
                <Input id="advanceDate" type="date" value={form.date} onChange={set("date")} />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="advanceMethod">How it was paid (optional)</Label>
              <Input id="advanceMethod" placeholder="e.g. cash, GPay" value={form.method} onChange={set("method")} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="advanceNote">Note (optional)</Label>
              <Input id="advanceNote" placeholder="e.g. which house" value={form.note} onChange={set("note")} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button onClick={handleSave} disabled={saving}>
              {saving ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!toDelete} onOpenChange={(open) => !open && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this advance?</AlertDialogTitle>
            <AlertDialogDescription>
              {toDelete &&
                `The record of ₹${toDelete.amount.toLocaleString("en-IN")} from ${toDelete.tenantName} will be removed. If they have only moved out, keep it.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleDelete}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
