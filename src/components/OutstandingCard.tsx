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

// Who still has to pay. Closed, it shows only the total; open it for the names, and a name for what it is for.
export const OutstandingCard = ({ owed, onOpenBill, onReceived }: OutstandingCardProps) => {
  if (!owed) return <Card className="p-4 text-sm text-muted-foreground">Could not load who still has to pay. Refresh to try again.</Card>;
  if (owed.length === 0) return <Card className="p-4 text-sm text-muted-foreground">Nothing to collect. Everyone has paid.</Card>;

  return (
    <Card>
      <details className="group/all">
        <summary className="flex cursor-pointer list-none items-center gap-2 p-4 [&::-webkit-details-marker]:hidden">
          <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground group-open/all:rotate-180" />
          <h2 className="flex-1 font-semibold">Still to collect</h2>
          <p className="font-bold">{rupees(owed.reduce((sum, t) => sum + t.total, 0))}</p>
        </summary>
        <div className="divide-y px-4 pb-2">
          {owed.map(({ tenant, total, items }) => (
            <details key={tenant} className="group/one">
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 py-2 [&::-webkit-details-marker]:hidden">
                <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground group-open/one:rotate-180" />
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
      </details>
    </Card>
  );
};
