import { useState } from "react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { RentBillPreview } from "@/components/RentBillPreview";
import { BillData } from "@/components/RentBillForm";
import { commonMeterFor, SHARED_METER } from "@/lib/billing";
import { Trash2, Receipt } from "lucide-react";

interface ReceiptRecord {
  id: string;
  receipt_date: string;
  tenant_name: string;
  record_type: "receipt" | "eb_bill_paid" | "eb_bill_aggregate" | "eb_used_aggregate" | "eb_meter_reading" | "eb_collection" | "advance" | "balance_due";
  eb_reading_last_month: number;
  eb_reading_this_month: number;
  units_consumed: number;
  eb_charges: number;
  rent_amount: number;
  total_amount: number;
  received_date: string;
  payment_mode?: string | null;
  receipts_count?: number; // Count of receipts used for aggregation
  consumer_number?: string | null;
  receipt_no?: string | null;
  created_at: string;
}

interface ReceiptDetailViewProps {
  receipt: ReceiptRecord | null;
  onBack: () => void;
  onDelete: (receiptId: string) => void;
  onRecordPayment?: (receiptId: string, tenantName: string, totalAmount: number) => void;
  // For eb_used_aggregate receipts: how many tenant receipts fed into the total.
  // Passed in by the parent (which already has the receipts list loaded) so this
  // component doesn't need its own API call.
  receiptsCount?: number | null;
  receipts?: ReceiptRecord[]; // the loaded bills, to show the owner the common meter behind this one
}

export const ReceiptDetailView = ({
  receipt,
  onBack,
  onDelete,
  onRecordPayment,
  receiptsCount = null,
  receipts = [],
}: ReceiptDetailViewProps) => {
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);

  if (!receipt) return null;

  const handleDelete = () => {
    onDelete(receipt.id);
    setIsDeleteDialogOpen(false);
    onBack();
  };

  const isEbBillPaid = receipt.record_type === 'eb_bill_paid';
  const isTenantEbBill = receipt.record_type === 'eb_bill_aggregate';
  const isTenantEbUsed = receipt.record_type === 'eb_used_aggregate';

  if (isEbBillPaid) {
    // EB bill paid record - consistent card layout
    return (
      <div className="space-y-4">
        <Card className="p-6 md:p-8">
          <div className="space-y-6">
            {/* Header Section */}
            <div className="bg-secondary/50 p-4 rounded-lg">
              <div className="mb-4">
                <p className="text-invoice-label text-sm uppercase tracking-wide">Record Type</p>
                <p className="text-xl font-bold mt-1">{receipt.tenant_name}</p>
              </div>
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-invoice-label text-sm uppercase tracking-wide">Receipt Date</p>
                  <p className="text-lg font-semibold mt-1">{format(new Date(receipt.receipt_date), 'MMM dd, yyyy')}</p>
                </div>
                {receipt.received_date && receipt.received_date !== '1970-01-01' && (
                  <div className="text-right">
                    <p className="text-invoice-label text-sm uppercase tracking-wide">Paid Date</p>
                    <p className="text-lg font-semibold mt-1 text-green-600">{format(new Date(receipt.received_date), 'MMM dd, yyyy')}</p>
                  </div>
                )}
              </div>
              {(receipt.consumer_number || receipt.receipt_no) && (
                <div className="flex justify-between items-start mt-4 pt-4 border-t border-invoice-border/50">
                  {receipt.consumer_number && (
                    <div>
                      <p className="text-invoice-label text-sm uppercase tracking-wide">Consumer Number</p>
                      <p className="text-sm font-medium mt-1">{receipt.consumer_number}</p>
                    </div>
                  )}
                  {receipt.receipt_no && (
                    <div className="text-right">
                      <p className="text-invoice-label text-sm uppercase tracking-wide">Receipt No</p>
                      <p className="text-sm font-medium mt-1">{receipt.receipt_no}</p>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Details Table */}
            <div className="border border-invoice-border rounded-lg overflow-hidden">
              <table className="w-full">
                <thead className="bg-secondary">
                  <tr>
                    <th className="text-left p-3 md:p-4 text-sm font-semibold">Description</th>
                    <th className="text-right p-3 md:p-4 text-sm font-semibold">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-invoice-border">
                  <tr>
                    <td className="p-3 md:p-4">
                      <p className="font-medium">EB Bill Payment</p>
                      <p className="text-sm text-invoice-label mt-1">
                        Units Consumed: {receipt.units_consumed.toFixed(0)}
                      </p>
                    </td>
                    <td className="p-3 md:p-4 text-right font-medium">₹{receipt.eb_charges.toFixed(2)}</td>
                  </tr>
                </tbody>
                <tfoot className="bg-invoice-total/10 border-t-2 border-invoice-total">
                  <tr>
                    <td className="p-3 md:p-4 font-bold text-base md:text-lg">TOTAL AMOUNT</td>
                    <td className="p-3 md:p-4 text-right font-bold text-xl md:text-2xl text-invoice-total">
                      ₹{receipt.total_amount.toFixed(2)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </Card>
        
        <div className="flex justify-center">
          <AlertDialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
            <AlertDialogTrigger asChild>
              <Button variant="destructive" className="flex items-center gap-2">
                <Trash2 className="h-4 w-4" />
                Delete Record
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Are you sure?</AlertDialogTitle>
                <AlertDialogDescription>
                  This action cannot be undone. This will permanently delete the EB bill payment record dated{" "}
                  <strong>{format(new Date(receipt.receipt_date), 'MMM dd, yyyy')}</strong>.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                  Delete Record
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    );
  }

  if (isTenantEbBill) {
    // Simple view for Tenant EB bill records
    return (
      <div className="space-y-6">
        <div className="text-center">
          <h2 className="text-2xl font-bold text-primary mb-2">Tenant EB Bill Summary</h2>
          <p className="text-muted-foreground">Aggregated EB charges from all tenants</p>
        </div>
        
        <div className="bg-card rounded-lg border p-6 space-y-4">
          <div className="text-center">
            <p className="text-sm text-muted-foreground">Month</p>
            <p className="text-xl font-semibold">{format(new Date(receipt.receipt_date), 'MMMM yyyy')}</p>
          </div>
          
          <div className="grid grid-cols-2 gap-4 text-center">
            <div>
              <p className="text-sm text-muted-foreground">Total Units</p>
              <p className="text-2xl font-bold">{receipt.units_consumed.toFixed(0)}</p>
            </div>
            <div>
              <p className="text-sm text-muted-foreground">Total EB Charges</p>
              <p className="text-2xl font-bold text-primary">₹{receipt.eb_charges.toFixed(2)}</p>
            </div>
          </div>
        </div>
        
        <div className="flex justify-center">
          <AlertDialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
            <AlertDialogTrigger asChild>
              <Button variant="destructive" className="flex items-center gap-2">
                <Trash2 className="h-4 w-4" />
                Delete Record
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Are you sure?</AlertDialogTitle>
                <AlertDialogDescription>
                  This action cannot be undone. This will permanently delete the Tenant EB bill record for{" "}
                  <strong>{format(new Date(receipt.receipt_date), 'MMMM yyyy')}</strong>.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                  Delete Record
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    );
  }

  if (isTenantEbUsed) {
    // Tenant EB Used record - consistent card layout
    return (
      <div className="space-y-4">
        <Card className="p-6 md:p-8">
          <div className="space-y-6">
            {/* Header Section */}
            <div className="bg-secondary/50 p-4 rounded-lg">
              <div className="mb-4">
                <p className="text-invoice-label text-sm uppercase tracking-wide">Record Type</p>
                <p className="text-xl font-bold mt-1">{receipt.tenant_name}</p>
              </div>
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-invoice-label text-sm uppercase tracking-wide">Receipt Date</p>
                  <p className="text-lg font-semibold mt-1">{format(new Date(receipt.receipt_date), 'MMM dd, yyyy')}</p>
                </div>
                <div className="text-right">
                  <p className="text-invoice-label text-sm uppercase tracking-wide">Receipts Count</p>
                  <p className="text-lg font-semibold mt-1">
                    {receiptsCount !== null ? receiptsCount : 'Calculating...'}
                  </p>
                </div>
              </div>
            </div>

            {/* Details Table */}
            <div className="border border-invoice-border rounded-lg overflow-hidden">
              <table className="w-full">
                <thead className="bg-secondary">
                  <tr>
                    <th className="text-left p-3 md:p-4 text-sm font-semibold">Description</th>
                    <th className="text-right p-3 md:p-4 text-sm font-semibold">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-invoice-border">
                  <tr>
                    <td className="p-3 md:p-4">
                      <p className="font-medium">Tenant EB Usage</p>
                      <p className="text-sm text-invoice-label mt-1">
                        Total Units Consumed: {receipt.units_consumed.toFixed(0)}
                      </p>
                      <p className="text-sm text-invoice-label">
                        From {receiptsCount !== null ? receiptsCount : 'Calculating...'} tenant receipts
                      </p>
                    </td>
                    <td className="p-3 md:p-4 text-right font-medium">₹{receipt.eb_charges.toFixed(2)}</td>
                  </tr>
                </tbody>
                <tfoot className="bg-invoice-total/10 border-t-2 border-invoice-total">
                  <tr>
                    <td className="p-3 md:p-4 font-bold text-base md:text-lg">TOTAL AMOUNT</td>
                    <td className="p-3 md:p-4 text-right font-bold text-xl md:text-2xl text-invoice-total">
                      ₹{receipt.total_amount.toFixed(2)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </Card>
        
        <div className="flex justify-center">
          <AlertDialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
            <AlertDialogTrigger asChild>
              <Button variant="destructive" className="flex items-center gap-2">
                <Trash2 className="h-4 w-4" />
                Delete Record
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Are you sure?</AlertDialogTitle>
                <AlertDialogDescription>
                  This action cannot be undone. This will permanently delete the Tenant EB Used record for{" "}
                  <strong>{format(new Date(receipt.receipt_date), 'MMMM yyyy')}</strong>.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                  Delete Record
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    );
  }

  // Regular tenant receipt - show full preview
  // Only show this for actual tenant receipts, not EB records
  if (isEbBillPaid || isTenantEbBill || isTenantEbUsed) {
    console.error('EB record reached regular receipt section - this should not happen');
    return (
      <div className="space-y-4">
        <Card className="p-6">
          <div className="text-center">
            <h2 className="text-xl font-bold text-red-600 mb-2">Error</h2>
            <p className="text-muted-foreground">This record type is not supported in the regular receipt view.</p>
          </div>
        </Card>
      </div>
    );
  }

  // A total equal to the rent means the EB charges were left out. Any other total includes them,
  // even when it is not rent + EB, as after a discount.
  const includeEbFee = receipt.eb_charges === 0 || Math.abs(receipt.total_amount - receipt.rent_amount) >= 0.01;

  const billData: BillData = {
    date: receipt.receipt_date,
    tenantName: receipt.tenant_name,
    lastMonthReading: receipt.eb_reading_last_month,
    currentMonthReading: receipt.eb_reading_this_month,
    rentAmount: receipt.rent_amount,
    ebRatePerUnit: receipt.units_consumed > 0 ? receipt.eb_charges / receipt.units_consumed : 0,
    includeEbFee: includeEbFee,
  };

  const isPaid = receipt.received_date && receipt.received_date !== '1970-01-01';
  const commonMeter = commonMeterFor(receipt, receipts.filter((r) => r.record_type === "receipt"));

  return (
    <RentBillPreview
      key={`${receipt.id}-${receipt.received_date}-${receipt.total_amount}`} // a changed bill needs a new picture
      data={billData}
      receivedDate={receipt.received_date}
      paymentMode={receipt.payment_mode}
      saved={{ units: receipt.units_consumed, ebCharges: receipt.eb_charges, total: receipt.total_amount }}
      action={
        <AlertDialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
          <AlertDialogTrigger asChild>
            <Button variant="destructive">
              <Trash2 className="h-4 w-4" />
              Delete Receipt
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Are you sure?</AlertDialogTitle>
              <AlertDialogDescription>
                This action cannot be undone. This will permanently delete the receipt for{" "}
                <strong>{receipt.tenant_name}</strong> dated{" "}
                <strong>{format(new Date(receipt.receipt_date), 'MMM dd, yyyy')}</strong>.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={handleDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                Delete Receipt
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      }
    >
      {receipt.receipt_no && (
        <Card className="p-4">
          <p className="text-sm text-muted-foreground">Your note (not on the tenant's receipt)</p>
          <p className="mt-1 font-medium whitespace-pre-wrap">{receipt.receipt_no}</p>
        </Card>
      )}
      {commonMeter && (
        <Card className="p-4">
          <p className="text-sm text-muted-foreground">Common meter (not on the tenant's receipt)</p>
          <p className="mt-1 font-medium">{commonMeter.from} → {commonMeter.to}: {commonMeter.units} units</p>
          <p className="text-sm">{SHARED_METER.subTenant} used {commonMeter.subUnits}, so {commonMeter.left} are left for this bill.</p>
        </Card>
      )}
      {!isPaid && onRecordPayment && (
        <div className="flex justify-center">
          <Button onClick={() => onRecordPayment(receipt.id, receipt.tenant_name, receipt.total_amount)}>
            <Receipt className="h-4 w-4" />
            Record Payment
          </Button>
        </div>
      )}
    </RentBillPreview>
  );
};
