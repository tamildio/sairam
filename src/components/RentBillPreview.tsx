import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { BillData } from "./RentBillForm";
import { Download, Share2 } from "lucide-react";
import html2canvas from "html2canvas";
import { type ReactNode, useRef, useState } from "react";
import { createReceipt } from "@/lib/api";
import { toast } from "sonner";

interface RentBillPreviewProps {
  data: BillData;
  receiptId?: string;
  onSave?: () => void;
  receivedDate?: string | null;
  paymentMode?: string | null;
  // The figures on a saved bill. Shown as they are, because units or the total may have been
  // corrected and then no longer follow from the readings. Also offers the picture to share.
  saved?: { units: number; ebCharges: number; total: number };
  children?: ReactNode; // shown under a saved bill, outside the picture
  action?: ReactNode; // a button beside Share receipt
}

const canShareFiles = () => {
  try {
    return navigator.canShare?.({ files: [new File([], "receipt.png", { type: "image/png" })] }) ?? false;
  } catch {
    return false;
  }
};

export const RentBillPreview = ({ data, receiptId, onSave, receivedDate, paymentMode, saved, children, action }: RentBillPreviewProps) => {
  const billRef = useRef<HTMLDivElement>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [savedReceiptId, setSavedReceiptId] = useState<string | undefined>(receiptId);
  const [isSharing, setIsSharing] = useState(false);
  const picture = useRef<File | null>(null);
  const sharesFiles = canShareFiles();
  const unitsRead = data.currentMonthReading - data.lastMonthReading;
  const unitsConsumed = saved?.units ?? unitsRead;
  const unitsAdjusted = Number((unitsConsumed - unitsRead).toFixed(2));
  const ebCharges = saved?.ebCharges ?? unitsConsumed * data.ebRatePerUnit;
  // Calculate total amount: include EB charges only if includeEbFee is true (default to true for backward compatibility)
  const sumOfLines = (data.includeEbFee !== false) 
    ? data.rentAmount + ebCharges 
    : data.rentAmount;
  const totalAmount = saved?.total ?? sumOfLines;
  const otherAmount = Number((totalAmount - sumOfLines).toFixed(2)); // e.g. a discount

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleDateString('en-IN', { 
      day: '2-digit', 
      month: 'long', 
      year: 'numeric' 
    });
  };

  const makePicture = () => html2canvas(billRef.current!, { scale: 2, backgroundColor: '#ffffff' });
  const fileName = `receipt-${data.tenantName}-${data.date}.png`;

  // On a phone this opens the share sheet (WhatsApp and so on); elsewhere it downloads the picture.
  const handleShare = async () => {
    setIsSharing(true);
    try {
      if (!picture.current) {
        const canvas = await makePicture();
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("The picture could not be made");
        picture.current = new File([blob], fileName, { type: "image/png" });
      }
      if (sharesFiles) {
        await navigator.share({ files: [picture.current] });
      } else {
        const url = URL.createObjectURL(picture.current);
        const link = document.createElement('a');
        link.download = fileName;
        link.href = url;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "AbortError") return; // closed the share sheet
      // iPhone refuses to share when making the picture took too long after the tap. It is ready now.
      if (name === "NotAllowedError") toast.info("The picture is ready. Tap Share Receipt once more.");
      else toast.error("Could not make the receipt picture");
    } finally {
      setIsSharing(false);
    }
  };

  const handleSaveAndDownload = async () => {
    if (!billRef.current) return;
    
    setIsSaving(true);
    
    try {
      // If receipt hasn't been saved yet, save it now
      let currentReceiptId = savedReceiptId;
      if (!currentReceiptId && data.receiptData) {
        console.log("💾 Saving receipt to database...");
        const receipt = await createReceipt(data.receiptData);
        currentReceiptId = receipt.id;
        setSavedReceiptId(currentReceiptId);
        console.log("✅ Receipt saved successfully:", receipt);
        toast.success("Receipt saved to database!");
      }
      
      // Download the receipt image
      const canvas = await makePicture();
      
      const link = document.createElement('a');
      link.download = fileName;
      link.href = canvas.toDataURL();
      link.click();
      
      // Call onSave callback to refresh the receipts list
      if (onSave) onSave();
    } catch (error) {
      console.error('Failed to save or download receipt:', error);
      toast.error(`Failed to save receipt: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card ref={billRef} className="p-6 md:p-8">
      <div className="space-y-6">

        <div className="bg-secondary/50 p-4 rounded-lg">
          <div className="mb-4">
            <p className="text-invoice-label text-sm uppercase tracking-wide">Tenant Name</p>
            <p className="text-xl font-bold mt-1">{data.tenantName}</p>
          </div>
          <div className="flex justify-between items-start">
            <div>
              <p className="text-invoice-label text-sm uppercase tracking-wide">Receipt Date</p>
              <p className="text-lg font-semibold mt-1">{formatDate(data.date)}</p>
            </div>
            {receivedDate && receivedDate !== '1970-01-01' && (
              <div className="text-right">
                <p className="text-invoice-label text-sm uppercase tracking-wide">Paid Date</p>
                <p className="text-lg font-semibold mt-1 text-green-600">{formatDate(receivedDate)}</p>
                {paymentMode && (
                  <p className="text-sm text-muted-foreground mt-1">
                    {paymentMode.replace('-', ' ').toUpperCase()}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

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
                  <p className="font-medium">Monthly Rent</p>
                </td>
                <td className="p-3 md:p-4 text-right font-medium">₹{data.rentAmount.toFixed(2)}</td>
              </tr>
              <tr>
                <td className="p-3 md:p-4">
                  <p className="font-medium">Electricity Charges</p>
                  <p className="text-sm text-invoice-label mt-1">
                    Last Reading: {data.lastMonthReading} units
                  </p>
                  <p className="text-sm text-invoice-label">
                    Current Reading: {data.currentMonthReading} units
                  </p>
                  {unitsAdjusted !== 0 && (
                    <p className="text-sm text-invoice-label">
                      Adjustment: {unitsAdjusted > 0 ? "+" : "−"}{Math.abs(unitsAdjusted)} units
                    </p>
                  )}
                  {data.includeEbFee !== false ? (
                    <p className="text-sm text-invoice-label">
                      Units Consumed: {unitsConsumed} × ₹{data.ebRatePerUnit.toFixed(2)}
                    </p>
                  ) : (
                    <p className="text-sm text-muted-foreground italic mt-1">
                      Electric Charges Excluded
                    </p>
                  )}
                </td>
                <td className="p-3 md:p-4 text-right font-medium">
                  {data.includeEbFee !== false ? (
                    `₹${ebCharges.toFixed(2)}`
                  ) : (
                    <span className="text-muted-foreground">₹0.00</span>
                  )}
                </td>
              </tr>
              {otherAmount !== 0 && (
                <tr>
                  <td className="p-3 md:p-4 font-medium">{otherAmount < 0 ? "Discount" : "Other charges"}</td>
                  <td className="p-3 md:p-4 text-right font-medium">{otherAmount < 0 ? "−" : ""}₹{Math.abs(otherAmount).toFixed(2)}</td>
                </tr>
              )}
            </tbody>
            <tfoot className="bg-invoice-total/10 border-t-2 border-invoice-total">
              <tr>
                <td className="p-3 md:p-4 font-bold text-base md:text-lg">TOTAL AMOUNT</td>
                <td className="p-3 md:p-4 text-right font-bold text-xl md:text-2xl text-invoice-total">
                  ₹{totalAmount.toFixed(2)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </Card>
    
    {children}

    {saved && (
      <div className="flex justify-center gap-3">
        <Button onClick={handleShare} disabled={isSharing}>
          {sharesFiles ? <Share2 className="h-4 w-4" /> : <Download className="h-4 w-4" />}
          {isSharing ? "Preparing..." : sharesFiles ? "Share Receipt" : "Download"}
        </Button>
        {action}
      </div>
    )}

    {onSave && (
      <div className="flex gap-2 justify-center">
        <Button 
          onClick={handleSaveAndDownload} 
          className="flex-1"
          disabled={isSaving}
        >
          <Download className="mr-2 h-4 w-4" />
          {isSaving ? "Saving..." : savedReceiptId ? "Download" : "Save & Download"}
        </Button>
      </div>
    )}
    </div>
  );
};
