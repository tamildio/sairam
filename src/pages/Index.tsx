import { Fragment, useState, useEffect, useMemo, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { RentBillForm, BillData } from "@/components/RentBillForm";
import { RentBillPreview } from "@/components/RentBillPreview";
import { PaymentModal } from "@/components/PaymentModal";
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
import { ReceiptDetailView } from "@/components/ReceiptDetailView";
import { EbRoundDialog } from "@/components/EbRoundDialog";
import { MeterReadingDialog } from "@/components/MeterReadingDialog";
import { EbCollectionDialog } from "@/components/EbCollectionDialog";
import { AdvancesView } from "@/components/AdvancesView";
import { FileText, ArrowLeft, Receipt, Gauge } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { OutstandingCard } from "@/components/OutstandingCard";
import type { TenantOwes } from "@/lib/outstanding";
import { RECENT_RECEIPT_MONTHS, fetchOutstanding, fetchRecentTenantReceipts, fetchRecentEbRecords, fetchReceiptById, monthsAgoStart, updateReceipt, deleteReceipt, computeEbReconciliation, computeEbRunningBalance, meterReadingsFrom, ebRoundKeyFor, ebRoundFormData, saveEbRound, monthlyMeterLog, createEbCollection, EbCollection, EbMeterReading, EbReadingChange, EbBillChange, EbRoundBill } from "@/lib/api";
import { format } from "date-fns";

interface ReceiptRecord {
  id: string;
  receipt_date: string;
  tenant_name: string;
  record_type: "receipt" | "eb_bill_paid" | "eb_bill_aggregate" | "eb_used_aggregate" | "eb_meter_reading" | "eb_collection" | "advance" | "balance_due";
  eb_reading_last_month: number;
  eb_reading_this_month: number;
  eb_rate_per_unit: number;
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

// The 3 fixed EB service connections for the house - not user-editable.
const EB_CONSUMER_NUMBERS = ["09270003185", "092700031893", "09270003636"];

const TABS = ["generate", "receipts", "eb"];
const EB_MONTHS_STEP = 8; // ~4 bi-monthly reconciliation rounds

// Months to load so that a round (YYYY-MM) and the month before it are both inside the window.
const ebMonthsFor = (roundKey: string | null) => {
  if (!roundKey) return EB_MONTHS_STEP;
  const [year, month] = roundKey.split("-").map(Number);
  const now = new Date();
  return Math.max(EB_MONTHS_STEP, (now.getFullYear() - year) * 12 + now.getMonth() + 1 - month + 2);
};

const Index = () => {
  // The open tab and page live in the link (?tab=eb&round=2027-01), so a browser refresh
  // stays on the same screen and the phone's back button closes an opened page.
  const [params, setParams] = useSearchParams();
  const tab = TABS.includes(params.get("tab") ?? "") ? params.get("tab")! : "generate";
  const openReceiptId = tab === "receipts" ? params.get("receipt") : null;
  const showAdvances = tab === "receipts" && params.get("view") === "advances";
  const roundParam = params.get("round") ?? "";
  const selectedEbRoundKey = tab === "eb" && /^\d{4}-(0[1-9]|1[0-2])$/.test(roundParam) ? roundParam : null;
  const openTab = (next: string) => setParams(next === "generate" ? {} : { tab: next }, { replace: true });

  const [billData, setBillData] = useState<BillData | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const [showBill, setShowBill] = useState(false);
  const [receipts, setReceipts] = useState<ReceiptRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [paymentModal, setPaymentModal] = useState<{
    isOpen: boolean;
    receiptId: string | null;
    tenantName: string;
    totalAmount: number;
  }>({
    isOpen: false,
    receiptId: null,
    tenantName: "",
    totalAmount: 0,
  });
  // An opened receipt that is older than the loaded months.
  const [olderReceipt, setOlderReceipt] = useState<ReceiptRecord | null>(null);
  const [unmarkBill, setUnmarkBill] = useState<EbRoundBill | null>(null);
  // Only recent data is loaded up front to keep page loads fast; "load more" widens the window.
  const RECEIPTS_MONTHS_STEP = RECENT_RECEIPT_MONTHS;
  const [receiptsMonths, setReceiptsMonths] = useState(RECEIPTS_MONTHS_STEP);
  const [receiptsHasMore, setReceiptsHasMore] = useState(true);
  const [receiptsVisibleMonths, setReceiptsVisibleMonths] = useState(1); // Receipts tab starts with one month
  const [owed, setOwed] = useState<TenantOwes[] | null>(null); // null = could not be loaded
  const [ebRecords, setEbRecords] = useState<ReceiptRecord[]>([]);
  const [ebMonths, setEbMonths] = useState(() => ebMonthsFor(selectedEbRoundKey));
  const [ebHasMore, setEbHasMore] = useState(true);
  const [ebLoading, setEbLoading] = useState(true);
  // Goes up after every save. Each tab fetches when it is open and has not loaded this version,
  // so only the tab on screen costs an API call.
  const [dataVersion, setDataVersion] = useState(0);
  const loadedVersion = useRef({ receipts: -1, eb: -1 });
  const [loadingMore, setLoadingMore] = useState<"receipts" | "eb" | null>(null);

  const [deleteMeterReading, setDeleteMeterReading] = useState<EbMeterReading | null>(null);
  // The EB round (bill month, YYYY-MM) open in the EB Round form; null = closed.
  const [ebRoundKey, setEbRoundKey] = useState<string | null>(null);
  // Date the My Meter Reading form opens on; null = closed.
  const [meterReadingDate, setMeterReadingDate] = useState<string | null>(null);
  const [showAllMeterLog, setShowAllMeterLog] = useState(false);
  // Round (bill month) the Extra EB Collection form is adding to; null = closed.
  const [collectionRoundKey, setCollectionRoundKey] = useState<string | null>(null);
  const [deleteCollection, setDeleteCollection] = useState<EbCollection | null>(null);

  // A round covers its billing month plus the month before it. The oldest loaded month
  // can't be fully reconciled (its neighbour isn't loaded), so rounds are only shown
  // once both of their months are inside the loaded window.
  const ebReconciliation = useMemo(() => {
    const oldestLoadedMonth = monthsAgoStart(ebMonths - 1).slice(0, 7);
    return computeEbReconciliation(ebRecords).filter((round) => round.periodKey > oldestLoadedMonth);
  }, [ebRecords, ebMonths]);

  const meterReadings = useMemo(() => meterReadingsFrom(ebRecords), [ebRecords]);

  const ebRunningBalance = useMemo(() => computeEbRunningBalance(ebReconciliation), [ebReconciliation]);

  const selectedEbRound = useMemo(
    () => ebReconciliation.find((r) => r.periodKey === selectedEbRoundKey) ?? null,
    [ebReconciliation, selectedEbRoundKey]
  );

  const extraBillNumbers = (selectedEbRound?.bills ?? [])
    .map((b) => b.consumerNumber)
    .filter((n): n is string => !!n && !EB_CONSUMER_NUMBERS.includes(n));

  // Receipts tab: only the newest `receiptsVisibleMonths` calendar months that have receipts.
  const receiptMonthKeys = useMemo(
    () => Array.from(new Set(receipts.map((r) => r.receipt_date.slice(0, 7)))).sort().reverse(),
    [receipts]
  );
  const visibleReceipts = useMemo(() => {
    const visible = new Set(receiptMonthKeys.slice(0, receiptsVisibleMonths));
    return receipts.filter((r) => r.record_type === "receipt" && visible.has(r.receipt_date.slice(0, 7)));
  }, [receipts, receiptMonthKeys, receiptsVisibleMonths]);

  // A bill opened from "Still to collect" can be older than the loaded months.
  useEffect(() => {
    if (!openReceiptId || loading || receipts.some((r) => r.id === openReceiptId) || olderReceipt?.id === openReceiptId) return;
    fetchReceiptById(openReceiptId).then(setOlderReceipt).catch(() => toast.error("Failed to load the bill"));
  }, [openReceiptId, loading, receipts, olderReceipt]);

  const selectedReceipt = openReceiptId
    ? receipts.find((r) => r.id === openReceiptId) ?? (olderReceipt?.id === openReceiptId ? olderReceipt : null)
    : null;

  const handleGenerate = (data: BillData, id: string) => {
    console.log("🎯 handleGenerate called with:", { data, id });
    console.log("📊 Setting state:", {
      billData: data,
      receiptId: id || null,
      showBill: true
    });
    setBillData(data);
    setReceiptId(id || null);
    setShowBill(true);
    console.log("✅ State updated, bill should now be visible");
  };

  const handleBack = () => {
    setShowBill(false);
    setBillData(null);
    setReceiptId(null);
  };

  const handleSave = () => {
    setShowBill(false);
    setBillData(null);
    setReceiptId(null);
    reloadData();
    toast.success("Receipt saved to history!");
  };



  const loadEb = async () => {
    setEbLoading(true);
    try {
      setEbRecords(await fetchRecentEbRecords(ebMonths));
    } catch (error) {
      loadedVersion.current.eb = -1; // opening the tab again retries
      toast.error("Failed to load EB data");
    } finally {
      setEbLoading(false);
    }
  };

  const loadReceipts = async () => {
    setLoading(true);
    try {
      const [recent, stillOwed] = await Promise.all([
        fetchRecentTenantReceipts(receiptsMonths),
        fetchOutstanding().catch(() => null), // the bills still show if only this fails
      ]);
      setReceipts(recent);
      setOwed(stillOwed);
      if (openReceiptId && !recent.some((r) => r.id === openReceiptId)) {
        setOlderReceipt(await fetchReceiptById(openReceiptId));
      }
    } catch (error) {
      loadedVersion.current.receipts = -1;
      toast.error("Failed to load receipts");
    } finally {
      setLoading(false);
    }
  };

  // Call after a save: the open tab reloads now, the other one when it is next opened.
  const reloadData = () => setDataVersion((v) => v + 1);

  const tabToLoad = tab === "eb" ? "eb" : tab === "receipts" && !showAdvances ? "receipts" : null;
  useEffect(() => {
    if (!tabToLoad || loadedVersion.current[tabToLoad] === dataVersion) return;
    loadedVersion.current[tabToLoad] = dataVersion;
    if (tabToLoad === "eb") loadEb();
    else loadReceipts();
    // Only the tab and the version decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabToLoad, dataVersion]);

  const handleLoadMoreReceipts = async () => {
    // Older months already fetched? Just reveal the next one - no API call.
    if (receiptsVisibleMonths < receiptMonthKeys.length) {
      setReceiptsVisibleMonths((v) => v + 1);
      return;
    }

    const nextMonths = receiptsMonths + RECEIPTS_MONTHS_STEP;
    setLoadingMore("receipts");
    try {
      const older = await fetchRecentTenantReceipts(nextMonths);
      setReceiptsHasMore(older.length > receipts.length);
      setReceipts(older);
      setReceiptsMonths(nextMonths);
      setReceiptsVisibleMonths((v) => v + 1);
    } catch (error) {
      toast.error("Failed to load older receipts");
    } finally {
      setLoadingMore(null);
    }
  };

  const handleLoadMoreEb = async () => {
    const nextMonths = ebMonths + EB_MONTHS_STEP;
    setLoadingMore("eb");
    try {
      const older = await fetchRecentEbRecords(nextMonths);
      setEbHasMore(older.length > ebRecords.length);
      setEbRecords(older);
      setEbMonths(nextMonths);
    } catch (error) {
      toast.error("Failed to load older EB records");
    } finally {
      setLoadingMore(null);
    }
  };

  const handleRecordPayment = (receiptId: string, tenantName: string, totalAmount: number) => {
    setPaymentModal({
      isOpen: true,
      receiptId,
      tenantName,
      totalAmount,
    });
  };

  const handlePaymentConfirm = async (paymentDate: string, paymentMode: string) => {
    if (!paymentModal.receiptId) return;
    
    try {
      await updateReceipt(paymentModal.receiptId, { 
        received_date: paymentDate,
        payment_mode: paymentMode 
      });
      toast.success(`Payment recorded successfully! Mode: ${paymentMode}`);
      reloadData();
    } catch (error) {
      toast.error("Failed to record payment");
    }
  };

  const handlePaymentModalClose = () => {
    setPaymentModal({
      isOpen: false,
      receiptId: null,
      tenantName: "",
      totalAmount: 0,
    });
  };

  const handleReceiptClick = (receipt: ReceiptRecord) => {
    setParams({ tab: "receipts", receipt: receipt.id });
  };

  const handleBackToReceipts = () => {
    openTab("receipts");
  };

  const handleDeleteReceipt = async (receiptId: string) => {
    try {
      await deleteReceipt(receiptId);
      toast.success("Receipt deleted successfully!");
      reloadData();
    } catch (error) {
      toast.error("Failed to delete receipt");
    }
  };

  // The round today belongs to: in a month without a bill, the round that ends next month.
  const openCurrentEbRound = () => setEbRoundKey(ebRoundKeyFor(new Date().toISOString().split("T")[0]));

  const handleConfirmUnmark = async () => {
    if (!unmarkBill) return;
    try {
      await deleteReceipt(unmarkBill.id);
      toast.success("Marked as not paid");
      reloadData();
    } catch (error) {
      toast.error("Failed to update payment");
    } finally {
      setUnmarkBill(null);
    }
  };

  const ebRoundMeters = useMemo(
    () => (ebRoundKey ? ebRoundFormData(ebRecords, ebRoundKey, EB_CONSUMER_NUMBERS) : []),
    [ebRecords, ebRoundKey]
  );

  const meterLog = useMemo(() => monthlyMeterLog(ebRecords, EB_CONSUMER_NUMBERS), [ebRecords]);

  const handleSaveMeterReadings = async (changes: EbReadingChange[]) => {
    try {
      await saveEbRound(changes, []);
      toast.success("Meter readings saved");
    } catch (error) {
      toast.error("Failed to save meter readings - some may not have been saved, please check");
      throw error;
    } finally {
      reloadData();
    }
  };

  // Suggestions for the Extra EB Collection form.
  const tenantNames = useMemo(
    () => Array.from(new Set([...receipts, ...ebRecords].filter(r => r.record_type === "receipt").map(r => r.tenant_name))).sort(),
    [receipts, ebRecords]
  );
  const paymentMethods = useMemo(
    () =>
      Array.from(
        new Set(
          ebRecords
            .filter(r => r.record_type === "receipt" || r.record_type === "eb_collection")
            .map(r => r.payment_mode)
            .filter((m): m is string => !!m)
        )
      ).sort(),
    [ebRecords]
  );

  const handleSaveCollection = async (collection: Omit<EbCollection, "id">) => {
    try {
      await createEbCollection(collection);
      toast.success(`Recorded ₹${collection.amount.toFixed(2)} from ${collection.tenantName}`);
    } catch (error) {
      toast.error("Failed to record the collection");
      throw error;
    } finally {
      reloadData();
    }
  };

  const handleConfirmDeleteCollection = async () => {
    if (!deleteCollection) return;
    try {
      await deleteReceipt(deleteCollection.id);
      toast.success("Collection removed");
      reloadData();
    } catch (error) {
      toast.error("Failed to remove the collection");
    } finally {
      setDeleteCollection(null);
    }
  };

  const handleSaveEbRound = async (bills: EbBillChange[]) => {
    try {
      const changed = await saveEbRound([], bills);
      toast.success(changed > 0 ? "EB round saved" : "Nothing changed");
    } catch (error) {
      toast.error("Failed to save the EB round - some changes may not have been saved, please check");
      throw error;
    } finally {
      reloadData();
    }
  };

  const handleConfirmDeleteMeterReading = async () => {
    if (!deleteMeterReading) return;
    try {
      await deleteReceipt(deleteMeterReading.id);
      toast.success("Meter reading deleted");
      reloadData();
    } catch (error) {
      toast.error("Failed to delete meter reading");
    } finally {
      setDeleteMeterReading(null);
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <div className="container max-w-[540px] mx-auto py-4 px-4">

        <Tabs
          value={tab}
          className="w-full"
          onValueChange={openTab}
        >
          <TabsList className="grid w-full grid-cols-3 mb-6">
            <TabsTrigger value="generate">Generate Bill</TabsTrigger>
            <TabsTrigger value="receipts">Receipts</TabsTrigger>
            <TabsTrigger value="eb">EB</TabsTrigger>
          </TabsList>

          <TabsContent value="generate">
            {/* Mobile: Show either form or bill */}
            <div className="md:hidden space-y-6">
              {!showBill ? (
                <RentBillForm onGenerate={handleGenerate} />
              ) : (
                <div className="space-y-4">
                  <div className="flex gap-2">
                    <Button onClick={handleBack} variant="outline" className="flex-1">
                      <ArrowLeft className="mr-2 h-4 w-4" />
                      Back to Form
                    </Button>
                  </div>
                  {billData && (
                    <RentBillPreview 
                      data={billData} 
                      receiptId={receiptId || undefined}
                      onSave={handleSave}
                    />
                  )}
                </div>
              )}
            </div>

            {/* Desktop: Show form or bill */}
            <div className="hidden md:block">
              {!showBill ? (
                <RentBillForm onGenerate={handleGenerate} />
              ) : (
                <div className="space-y-4">
                  <div className="flex gap-2">
                    <Button onClick={handleBack} variant="outline" className="flex-1">
                      <ArrowLeft className="mr-2 h-4 w-4" />
                      Back to Form
                    </Button>
                  </div>
                  {billData && (
                    <RentBillPreview 
                      data={billData} 
                      receiptId={receiptId || undefined}
                      onSave={handleSave}
                    />
                  )}
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="receipts">
            {showAdvances ? (
              <AdvancesView onBack={() => openTab("receipts")} />
            ) : selectedReceipt ? (
              <div className="space-y-4">
                <div className="flex gap-2">
                  <Button onClick={handleBackToReceipts} variant="outline" className="flex-1">
                    <ArrowLeft className="mr-2 h-4 w-4" />
                    Back to Receipts
                  </Button>
                </div>
                <ReceiptDetailView
                  receipt={selectedReceipt}
                  receipts={receipts}
                  onBack={handleBackToReceipts}
                  onDelete={handleDeleteReceipt}
                  onRecordPayment={handleRecordPayment}
                />
              </div>
            ) : (
              <div className="space-y-4">
                {loading ? (
                  <Card className="p-6">
                    <div className="text-center py-8">
                      <div className="text-muted-foreground">Loading receipts...</div>
                    </div>
                  </Card>
                ) : visibleReceipts.length === 0 ? (
                  <Card className="p-6">
                    <div className="text-center py-12">
                      <Receipt className="h-16 w-16 mx-auto mb-4 text-muted-foreground/40" />
                      <h3 className="text-lg font-semibold mb-2">No Receipts Found</h3>
                      <p className="text-muted-foreground mb-4">
                        You haven't generated any receipts yet
                      </p>
                    </div>
                  </Card>
              ) : (
                visibleReceipts
                  .map((receipt, i, list) => (
                    <Fragment key={receipt.id}>
                    {(i === 0 || receipt.receipt_date.slice(0, 7) !== list[i - 1].receipt_date.slice(0, 7)) && (
                      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide pt-2">
                        {format(new Date(`${receipt.receipt_date.slice(0, 7)}-01`), 'MMMM yyyy')}
                      </h3>
                    )}
                    <Card 

                      className="p-4 sm:p-6 cursor-pointer hover:shadow-md transition-shadow"
                      onClick={() => handleReceiptClick(receipt)}
                    >
                      <div className="space-y-4">
                        <div className="flex items-start justify-between gap-4">
                          <div>
                            <h3 className="font-semibold text-lg">{receipt.tenant_name}</h3>
                            <p className="text-sm text-muted-foreground">
                              {format(new Date(receipt.receipt_date), 'MMM dd, yyyy')}
                            </p>
                          </div>
                          <Badge variant="outline" className="text-lg font-semibold">
                            ₹{receipt.total_amount.toFixed(2)}
                          </Badge>
                        </div>
                        {receipt.receipt_no && <p className="text-sm text-orange-600">Note: {receipt.receipt_no}</p>}

                        <div className="grid grid-cols-2 gap-3 text-sm">
                          <div>
                            <p className="text-muted-foreground">Current Reading</p>
                            <p className="font-medium">{receipt.eb_reading_this_month.toFixed(0)}</p>
                          </div>
                          <div>
                            <p className="text-muted-foreground">Units Consumed</p>
                            <p className="font-medium">{receipt.units_consumed.toFixed(0)}</p>
                          </div>
                          <div>
                            <p className="text-muted-foreground">EB Charges</p>
                            <p className="font-medium">₹{receipt.eb_charges.toFixed(2)}</p>
                          </div>
                          <div>
                            <p className="text-muted-foreground">Payment Status</p>
                            {receipt.received_date && receipt.received_date !== '1970-01-01' ? (
                              <p className="font-medium text-primary">
                                {format(new Date(receipt.received_date), 'MMM dd, yyyy')}
                              </p>
                            ) : (
                              <Badge variant="secondary">Pending</Badge>
                            )}
                          </div>
                        </div>
                      </div>
                    </Card>
                    </Fragment>
                  ))
                )}
                {!loading && (receiptsHasMore || receiptsVisibleMonths < receiptMonthKeys.length) && (
                  <Button
                    variant="outline"
                    className="w-full"
                    disabled={loadingMore === "receipts"}
                    onClick={handleLoadMoreReceipts}
                  >
                    {loadingMore === "receipts" ? "Loading..." : "Show previous month"}
                  </Button>
                )}
                {!loading && (
                  <OutstandingCard
                    owed={owed}
                    onOpenBill={(id) => setParams({ tab: "receipts", receipt: id })}
                    onReceived={handleRecordPayment}
                  />
                )}
                {!loading && (
                  <div className="text-center">
                    <Button variant="link" size="sm" onClick={() => setParams({ tab: "receipts", view: "advances" })}>
                      View advances
                    </Button>
                  </div>
                )}
              </div>
            )}
          </TabsContent>

          <TabsContent value="eb">
            {selectedEbRound ? (
              <div className="space-y-4">
                <div className="flex gap-2">
                  <Button onClick={() => openTab("eb")} variant="outline" className="flex-1">
                    <ArrowLeft className="mr-2 h-4 w-4" />
                    Back to Reconciliation
                  </Button>
                </div>

                <Card className="p-6">
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-xl font-semibold">
                      {format(new Date(`${selectedEbRound.periodKey}-01`), 'MMMM yyyy')}
                    </h3>
                    <Badge variant="secondary">
                      {selectedEbRound.isPending ? "Awaiting bill" : `${selectedEbRound.billCount} bill${selectedEbRound.billCount !== 1 ? 's' : ''}`}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-3 gap-3 text-sm">
                    <div>
                      <p className="text-muted-foreground">Paid to EB</p>
                      <p className="font-medium">
                        {selectedEbRound.isPending ? "—" : `₹${selectedEbRound.totalPaid.toFixed(2)}`}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Charged to Tenants</p>
                      <p className="font-medium">₹{selectedEbRound.totalCharged.toFixed(2)}</p>
                      {selectedEbRound.extraCollected > 0 && (
                        <p className="text-xs text-muted-foreground">incl. ₹{selectedEbRound.extraCollected.toFixed(2)} extra collected</p>
                      )}
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        {selectedEbRound.isPending ? "Charged So Far" : "Difference"}
                      </p>
                      {selectedEbRound.isPending ? (
                        <p className="font-semibold">₹{selectedEbRound.totalCharged.toFixed(2)}</p>
                      ) : (
                        <p className={`font-semibold ${selectedEbRound.variance > 0 ? 'text-red-600' : selectedEbRound.variance < 0 ? 'text-green-600' : ''}`}>
                          {selectedEbRound.variance > 0 ? '+' : ''}₹{selectedEbRound.variance.toFixed(2)}
                        </p>
                      )}
                    </div>
                  </div>
                  <p className="mt-4 text-sm text-muted-foreground">
                    {selectedEbRound.isPending
                      ? `${selectedEbRound.unitsCharged.toFixed(0)} units charged so far`
                      : `${selectedEbRound.unitsBilled.toFixed(0)} units billed • ${selectedEbRound.unitsCharged.toFixed(0)} charged to tenants • ${(selectedEbRound.unitsBilled - selectedEbRound.unitsCharged).toFixed(0)} not charged`}
                  </p>
                </Card>

                <Card className="p-6">
                  <h4 className="font-semibold mb-1">Your EB Meter Readings</h4>
                  <p className="text-xs text-muted-foreground mb-3">
                    Readings you took on the days you read the tenant meters.
                  </p>
                  {selectedEbRound.meters.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No meter readings for this round. Use "Add My Reading" on the EB tab to add the readings you take with the tenants.
                    </p>
                  ) : (
                    <div className="divide-y">
                      {selectedEbRound.meters.map((m) => (
                        <div key={m.consumerNumber} className="py-3 text-sm space-y-1">
                          <p className="font-medium">{m.consumerNumber}</p>
                          {m.endReading ? (
                            <div className="flex items-center justify-between gap-2 text-muted-foreground">
                              <span>Your reading on {format(new Date(m.endReading.date), 'dd MMM')}: {m.endReading.reading}</span>
                              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setDeleteMeterReading(m.endReading)}>
                                Delete
                              </Button>
                            </div>
                          ) : (
                            <p className="text-muted-foreground">No reading of yours this month</p>
                          )}
                          {m.ebReading !== null && (
                            <p className="text-muted-foreground">EB's reading on the bill: {m.ebReading}</p>
                          )}
                          {m.carryForwardUnits !== null && (
                            <p className="text-blue-700">
                              {m.carryForwardUnits.toFixed(0)} units (≈₹{(m.carryForwardAmount ?? 0).toFixed(0)}) used after your reading — tenants pay for these next round
                            </p>
                          )}
                          {m.sameWindowUnits !== null && m.startReading && m.endReading && (
                            <p className="text-muted-foreground">
                              Used {format(new Date(m.startReading.date), 'dd MMM')} → {format(new Date(m.endReading.date), 'dd MMM')}: {m.sameWindowUnits.toFixed(0)} units (same dates as the tenant readings)
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </Card>

                <Card className="p-6">
                  <h4 className="font-semibold mb-3">Tenant EB Usage by Month</h4>
                  {selectedEbRound.monthlyCharges.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No tenant EB usage recorded for this period</p>
                  ) : (
                    <div className="divide-y">
                      {selectedEbRound.monthlyCharges.map((m) => (
                        <div key={m.monthKey} className="py-2">
                          <div className="flex items-center justify-between text-sm">
                            <div>
                              <p className="font-medium">{format(new Date(`${m.monthKey}-01`), 'MMMM yyyy')}</p>
                              <p className="text-muted-foreground">{m.unitsConsumed.toFixed(0)} units consumed</p>
                            </div>
                            <p className="font-semibold">₹{m.amount.toFixed(2)}</p>
                          </div>
                          {m.tenants.length > 0 && (
                            <div className="mt-2 ml-3 pl-3 border-l-2 space-y-1">
                              {m.tenants.map((t, i) => (
                                <div key={`${t.tenantName}-${i}`} className="flex items-center justify-between text-xs text-muted-foreground">
                                  <span>{t.tenantName} • {t.unitsConsumed.toFixed(0)} units</span>
                                  <span>₹{t.amount.toFixed(2)}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </Card>

                <Card className="p-6">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="font-semibold">Extra EB Collections</h4>
                    <Button size="sm" variant="outline" onClick={() => setCollectionRoundKey(selectedEbRound.periodKey)}>
                      + Add
                    </Button>
                  </div>
                  {selectedEbRound.collections.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      None. If you collected money from a tenant to cover this round's shortfall, add it here so it counts
                      towards Charged to Tenants.
                    </p>
                  ) : (
                    <div className="divide-y">
                      {selectedEbRound.collections.map((c) => (
                        <div key={c.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                          <div>
                            <p className="font-medium">{c.tenantName}</p>
                            <p className="text-xs text-muted-foreground">
                              {c.collectedDate
                                ? [format(new Date(c.collectedDate), 'dd MMM yyyy'), c.method].filter(Boolean).join(" • ")
                                : <span className="font-medium text-orange-600">Not received yet</span>}
                            </p>
                            {c.note && <p className="text-xs text-muted-foreground">"{c.note}"</p>}
                          </div>
                          <div className="flex items-center gap-2">
                            <p className="font-semibold">₹{c.amount.toFixed(2)}</p>
                            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setDeleteCollection(c)}>
                              Delete
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </Card>

                <Card className="p-6">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="font-semibold">EB Bills by Service</h4>
                    <Button size="sm" variant="outline" onClick={() => setEbRoundKey(selectedEbRound.periodKey)}>
                      Edit round
                    </Button>
                  </div>
                  <div className="divide-y">
                    {[...EB_CONSUMER_NUMBERS, ...extraBillNumbers].map((consumerNumber) => {
                      const bill = selectedEbRound.bills.find((b) => b.consumerNumber === consumerNumber);
                      return (
                        <div key={consumerNumber} className="flex items-center justify-between gap-3 py-3 text-sm">
                          <div>
                            <p className="font-medium">{consumerNumber}</p>
                            {bill ? (
                              <>
                              <p className="text-muted-foreground">
                                Paid • {bill.unitsConsumed.toFixed(0)} units
                                {bill.paidDate ? ` • ${format(new Date(bill.paidDate), 'MMM dd, yyyy')}` : ""}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                Recorded {format(new Date(bill.recordedDate), 'dd MMM yyyy')}
                                {bill.ebReading !== null ? ` • EB's reading ${bill.ebReading}` : ""}
                              </p>
                              </>
                            ) : (
                              <p className="text-amber-600">Not paid</p>
                            )}
                          </div>
                          <div className="flex flex-col items-end gap-1">
                            {bill && <p className="font-semibold">₹{bill.amount.toFixed(2)}</p>}
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                bill ? setUnmarkBill(bill) : setEbRoundKey(selectedEbRound.periodKey)
                              }
                            >
                              {bill ? "Mark unpaid" : "Mark paid"}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </Card>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap justify-center gap-2">
                  <Button onClick={openCurrentEbRound} className="flex items-center gap-2">
                    <Receipt className="h-4 w-4" />
                    Record EB Round
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => setMeterReadingDate(new Date().toISOString().split("T")[0])}
                    className="flex items-center gap-2"
                  >
                    <Gauge className="h-4 w-4" />
                    Add My Reading
                  </Button>
                </div>
                <p className="text-xs text-center text-muted-foreground -mt-2">
                  Record EB Round: EB's bimonthly reading and the bill payment. Add My Reading: your own monthly reading.
                </p>

                {ebReconciliation.length > 0 && (
                  <div className="space-y-3">
                    {ebRunningBalance.roundCount > 0 && (
                      <>
                        <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                          Running Balance
                        </h3>
                        <Card className="p-4">
                          <div className="grid grid-cols-3 gap-3 text-sm">
                            <div>
                              <p className="text-muted-foreground">Paid to EB</p>
                              <p className="font-medium">₹{ebRunningBalance.totalPaid.toFixed(2)}</p>
                            </div>
                            <div>
                              <p className="text-muted-foreground">Charged to Tenants</p>
                              <p className="font-medium">₹{ebRunningBalance.totalCharged.toFixed(2)}</p>
                              {ebRunningBalance.extraCollected > 0 && (
                                <p className="text-xs text-muted-foreground">incl. ₹{ebRunningBalance.extraCollected.toFixed(2)} extra collected</p>
                              )}
                            </div>
                            <div>
                              <p className="text-muted-foreground">Total Difference</p>
                              <p className={`font-semibold ${ebRunningBalance.variance > 0 ? 'text-red-600' : ebRunningBalance.variance < 0 ? 'text-green-600' : ''}`}>
                                {ebRunningBalance.variance > 0 ? '+' : ''}₹{ebRunningBalance.variance.toFixed(2)}
                              </p>
                            </div>
                          </div>
                          <p className="mt-3 text-xs text-muted-foreground">
                            {ebRunningBalance.unitsBilled.toFixed(0)} units billed • {ebRunningBalance.unitsCharged.toFixed(0)} charged to tenants • {(ebRunningBalance.unitsBilled - ebRunningBalance.unitsCharged).toFixed(0)} not charged
                          </p>
                          <p className="mt-2 text-xs text-muted-foreground">
                            Across the {ebRunningBalance.roundCount} billed round{ebRunningBalance.roundCount !== 1 ? 's' : ''} shown below. Tenant readings are taken a few days before EB's, so a single round can look off; that shift mostly evens out here.
                          </p>
                        </Card>
                      </>
                    )}
                    <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                      EB Reconciliation
                    </h3>
                    {ebReconciliation.map((round) => (
                      <Card
                        key={round.periodKey}
                        className={`p-4 cursor-pointer hover:shadow-md transition-shadow ${round.isPending ? 'border-dashed' : ''}`}
                        onClick={() => setParams({ tab: "eb", round: round.periodKey })}
                      >
                        <div className="flex items-center justify-between mb-3">
                          <h4 className="font-semibold">
                            {format(new Date(`${round.periodKey}-01`), 'MMMM yyyy')}
                          </h4>
                          <Badge variant="secondary">
                            {round.isPending
                              ? "Awaiting bill"
                              : `${round.billCount} bill${round.billCount !== 1 ? 's' : ''}`}
                          </Badge>
                        </div>
                        <div className="grid grid-cols-3 gap-3 text-sm">
                          <div>
                            <p className="text-muted-foreground">Paid to EB</p>
                            <p className="font-medium">
                              {round.isPending ? "—" : `₹${round.totalPaid.toFixed(2)}`}
                            </p>
                          </div>
                          <div>
                            <p className="text-muted-foreground">Charged to Tenants</p>
                            <p className="font-medium">₹{round.totalCharged.toFixed(2)}</p>
                            {round.extraCollected > 0 && (
                              <p className="text-xs text-muted-foreground">incl. ₹{round.extraCollected.toFixed(2)} extra</p>
                            )}
                          </div>
                          <div>
                            <p className="text-muted-foreground">
                              {round.isPending ? "Charged So Far" : "Difference"}
                            </p>
                            {round.isPending ? (
                              <p className="font-semibold">₹{round.totalCharged.toFixed(2)}</p>
                            ) : (
                              <p className={`font-semibold ${round.variance > 0 ? 'text-red-600' : round.variance < 0 ? 'text-green-600' : ''}`}>
                                {round.variance > 0 ? '+' : ''}₹{round.variance.toFixed(2)}
                              </p>
                            )}
                          </div>
                        </div>
                        <p className="mt-3 text-xs text-muted-foreground">
                          {round.isPending
                            ? `${round.unitsCharged.toFixed(0)} units charged so far`
                            : `${round.unitsBilled.toFixed(0)} units billed • ${round.unitsCharged.toFixed(0)} charged to tenants • ${(round.unitsBilled - round.unitsCharged).toFixed(0)} not charged`}
                        </p>
                        {round.carryForwardUnits > 0 && (
                          <p className="mt-1 text-xs text-blue-700">
                            Includes {round.carryForwardUnits.toFixed(0)} units (≈₹{round.carryForwardAmount.toFixed(0)}) used after your readings — tenants pay for these next round
                          </p>
                        )}
                      </Card>
                    ))}
                    {ebHasMore && (
                      <Button
                        variant="outline"
                        className="w-full"
                        disabled={loadingMore === "eb"}
                        onClick={handleLoadMoreEb}
                      >
                        {loadingMore === "eb" ? "Loading..." : "Show older records"}
                      </Button>
                    )}
                  </div>
                )}

                {meterLog.length > 0 && (
                  <div className="space-y-3">
                    <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                      My Meter Readings
                    </h3>
                    <Card className="p-0 overflow-hidden">
                      <div className="grid grid-cols-[5.5rem_repeat(3,1fr)] gap-2 px-4 py-2 text-[11px] uppercase tracking-wide text-muted-foreground border-b">
                        <span>Month</span>
                        {EB_CONSUMER_NUMBERS.map((n) => (
                          <span key={n} className="text-right">…{n.slice(-4)}</span>
                        ))}
                      </div>
                      <div className="divide-y">
                        {(showAllMeterLog ? meterLog : meterLog.slice(0, 6)).map((row) => (
                          <button
                            key={row.monthKey}
                            type="button"
                            className="w-full text-left px-4 py-2 hover:bg-muted/50 transition-colors"
                            onClick={() => setMeterReadingDate(row.date)}
                          >
                            <div className="grid grid-cols-[5.5rem_repeat(3,1fr)] gap-2 text-sm items-baseline">
                              <div>
                                <p className="font-medium">{format(new Date(`${row.monthKey}-01`), 'MMM yyyy')}</p>
                                <p className="text-xs text-muted-foreground">{format(new Date(row.date), 'dd MMM')}</p>
                              </div>
                              {EB_CONSUMER_NUMBERS.map((n) => {
                                const cell = row.cells[n];
                                return (
                                  <div key={n} className="text-right">
                                    {cell ? (
                                      <>
                                        <p>{cell.reading.reading}</p>
                                        <p className="text-xs text-muted-foreground">
                                          {cell.usedSincePrevious !== null ? `+${cell.usedSincePrevious.toFixed(0)}` : "first"}
                                        </p>
                                      </>
                                    ) : (
                                      <p className="text-muted-foreground">—</p>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                            {row.tenantUnits !== null && (
                              <p className="text-xs text-muted-foreground mt-1">
                                Tenants charged {row.tenantUnits.toFixed(0)} units this month
                              </p>
                            )}
                          </button>
                        ))}
                      </div>
                      {meterLog.length > 6 && (
                        <button
                          type="button"
                          className="w-full px-4 py-2 text-sm text-muted-foreground hover:bg-muted/50 border-t"
                          onClick={() => setShowAllMeterLog((v) => !v)}
                        >
                          {showAllMeterLog ? "Show fewer months" : `Show all ${meterLog.length} months`}
                        </button>
                      )}
                    </Card>
                    <p className="text-xs text-muted-foreground">
                      Tap a month to edit it. "+" is units used since your previous reading of that meter.
                    </p>
                  </div>
                )}

                {ebLoading && ebRecords.length === 0 ? (
                  <Card className="p-6">
                    <div className="text-center py-8">
                      <div className="text-muted-foreground">Loading EB data...</div>
                    </div>
                  </Card>
                ) : ebReconciliation.length === 0 && (
                  <Card className="p-6">
                    <div className="text-center py-12">
                      <Receipt className="h-16 w-16 mx-auto mb-4 text-muted-foreground/40" />
                      <h3 className="text-lg font-semibold mb-2">No EB Records Found</h3>
                      <p className="text-muted-foreground mb-4">
                        No EB bill payments or usage records yet
                      </p>
                    </div>
                  </Card>
                )}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>

      {/* Payment Modal */}
      <PaymentModal
        isOpen={paymentModal.isOpen}
        onClose={handlePaymentModalClose}
        onConfirm={handlePaymentConfirm}
        tenantName={paymentModal.tenantName}
        totalAmount={paymentModal.totalAmount}
      />

      {/* Mark-unpaid confirmation */}
      <AlertDialog open={!!unmarkBill} onOpenChange={(open) => !open && setUnmarkBill(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Mark as not paid?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the recorded payment for {unmarkBill?.consumerNumber}
              {unmarkBill ? ` (₹${unmarkBill.amount.toFixed(2)})` : ""}. You can record it again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmUnmark}>Mark unpaid</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <MeterReadingDialog
        initialDate={meterReadingDate}
        consumerNumbers={EB_CONSUMER_NUMBERS}
        readings={meterReadings}
        onClose={() => setMeterReadingDate(null)}
        onSave={handleSaveMeterReadings}
      />

      <EbRoundDialog
        roundKey={ebRoundKey}
        meters={ebRoundMeters}
        onClose={() => setEbRoundKey(null)}
        onSave={handleSaveEbRound}
      />

      <EbCollectionDialog
        roundKey={collectionRoundKey}
        suggestedAmount={
          collectionRoundKey
            ? ebReconciliation.find(r => r.periodKey === collectionRoundKey && !r.isPending)?.variance ?? null
            : null
        }
        tenantNames={tenantNames}
        methods={paymentMethods}
        onClose={() => setCollectionRoundKey(null)}
        onSave={handleSaveCollection}
      />

      <AlertDialog open={!!deleteCollection} onOpenChange={(open) => !open && setDeleteCollection(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this collection?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteCollection
                ? `₹${deleteCollection.amount.toFixed(2)} from ${deleteCollection.tenantName} will no longer count towards this round. You can add it again.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmDeleteCollection}>Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleteMeterReading} onOpenChange={(open) => !open && setDeleteMeterReading(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this meter reading?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteMeterReading
                ? `Your reading of ${deleteMeterReading.reading} on ${deleteMeterReading.consumerNumber} (${format(new Date(deleteMeterReading.date), 'dd MMM yyyy')}) will be removed. You can record it again.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmDeleteMeterReading}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    </div>
  );
};
export default Index;