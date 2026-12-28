import { format } from "date-fns";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { OwedItem, TenantOwes } from "@/lib/outstanding";

const rupees = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const label = ({ kind, date }: OwedItem) => {
  const month = format(new Date(`${date.slice(0, 7)}-01T00:00:00`), "MMMM yyyy");
  return kind === "receipt" ? `${month} bill` : kind === "balance_due" ? `Rest of ${month} bill` : `EB shortfall, ${month}`;
};

interface OutstandingCardProps {
  owed: TenantOwes[] | null; // null = could not be loaded
  onOpenBill: (id: string) => void;
  onReceived: (id: string, tenant: string, amount: number) => void;
}

// Who still has to pay, and how much. Tap a name to see what it is for.
export const OutstandingCard = ({ owed, onOpenBill, onReceived }: OutstandingCardProps) => {
  if (!owed) return <Card className="p-4 text-sm text-muted-foreground">Could not load who still has to pay. Refresh to try again.</Card>;
  if (owed.length === 0) return <Card className="p-4 text-sm text-muted-foreground">Nothing to collect. Everyone has paid.</Card>;

  return (
    <Card className="p-4 sm:p-6">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="font-semibold">Still to collect</h2>
        <p className="text-xl font-bold">{rupees(owed.reduce((sum, t) => sum + t.total, 0))}</p>
      </div>
      <div className="mt-2 divide-y">
        {owed.map(({ tenant, total, items }) => (
          <details key={tenant} className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 py-2 [&::-webkit-details-marker]:hidden">
              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground group-open:rotate-180" />
              <span className="flex-1">{tenant}</span>
              <span className="font-medium">{rupees(total)}</span>
            </summary>
            <ul className="space-y-3 pb-3 pl-6">
              {items.map((item) => (
                <li key={item.id} className="flex items-center gap-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <p>{label(item)}: <span className="font-medium">{rupees(item.amount)}</span></p>
                    {item.note && <p className="break-words text-muted-foreground">{item.note}</p>}
                  </div>
                  {item.kind === "receipt" ? (
                    <Button variant="outline" size="sm" onClick={() => onOpenBill(item.id)}>Open bill</Button>
                  ) : (
                    <Button variant="outline" size="sm" onClick={() => onReceived(item.id, tenant, item.amount)}>Received</Button>
                  )}
                </li>
              ))}
            </ul>
          </details>
        ))}
      </div>
    </Card>
  );
};
