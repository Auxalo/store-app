"use client";

import { Loader2, Printer } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import type { Sale, SaleItem } from "@/db/local/types";
import type { ReceiptExchange } from "@/features/pharmacy/core/receipt";
import { printPageReceiptInWindow } from "@/lib/print/print-window";
import {
  type PrintResult,
  usePrintReceipt,
} from "@/lib/print/use-print-receipt";
import { usePreferences } from "@/stores/preferences";
import { ShareReceiptButton } from "./share-receipt-button";

/**
 * The one Print button. It prints the way this device was set up (Settings → Printer), in one tap.
 * If it cannot, it says why in plain words and offers: try again, a backup (share the receipt, when
 * given) or the normal print window. The thing being printed is never affected.
 */
export function PrintAction({
  run,
  runInWindow,
  fallback,
  className,
  autoPrint = false,
}: {
  run: () => Promise<PrintResult>;
  /** The same receipt through the print window (the way out); the receipt shown on the page if not given. */
  runInWindow?: () => Promise<PrintResult>;
  /** An extra way out when printing fails, e.g. sharing the receipt. */
  fallback?: ReactNode;
  className?: string;
  /** Print as soon as this appears, when the device is set to print by itself. */
  autoPrint?: boolean;
}) {
  const t = useTranslations("printer");
  const wantsAuto = usePreferences((s) => s.printer.autoPrint);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<PrintResult | null>(null);
  const [autoDone, setAutoDone] = useState(false);

  async function go() {
    setBusy(true);
    setProblem(null);
    const result = await run();
    setBusy(false);
    if (result.ok) toast.success(t("printed"));
    else setProblem(result);
  }

  // Printing by itself, once, when this first appears.
  if (autoPrint && wantsAuto && !autoDone) {
    setAutoDone(true);
    queueMicrotask(() => void go());
  }

  const notSet = problem && !problem.ok && problem.code === "NOT_CHOSEN";
  return (
    <>
      <Button
        className={className}
        onClick={() => void go()}
        disabled={busy}
        data-testid="print-receipt"
      >
        {busy ? (
          <Loader2 className="animate-spin" aria-hidden />
        ) : (
          <Printer aria-hidden />
        )}
        {busy ? t("printing") : t("print")}
      </Button>
      <ResponsiveDialog
        open={!!problem && !problem.ok}
        onOpenChange={(open) => !open && setProblem(null)}
        title={notSet ? t("notSetTitle") : t("failTitle")}
      >
        <div className="flex flex-col gap-3" data-testid="print-problem">
          <p className="text-sm">
            {notSet
              ? t("notSetBody")
              : t(
                  `fail_${problem && !problem.ok ? problem.code : "UNKNOWN"}` as never,
                )}
          </p>
          {notSet ? null : (
            <ul className="list-disc space-y-0.5 ps-5 text-xs text-muted-foreground">
              <li>{t("checkOn")}</li>
              <li>{t("checkBluetooth")}</li>
              <li>{t("checkPaper")}</li>
            </ul>
          )}
          <div className="flex flex-col gap-2">
            {notSet ? (
              <Button asChild data-testid="print-go-setup">
                <Link href="/settings/printer">{t("setup")}</Link>
              </Button>
            ) : (
              <Button onClick={() => void go()} data-testid="print-retry">
                {t("retry")}
              </Button>
            )}
            {fallback}
            <Button
              variant="outline"
              onClick={() => {
                setProblem(null);
                if (runInWindow) void runInWindow();
                else printPageReceiptInWindow();
              }}
              data-testid="print-system"
            >
              {t("systemPrint")}
            </Button>
          </div>
        </div>
      </ResponsiveDialog>
    </>
  );
}

/** Print button for a sale receipt. */
export function PrintButton({
  sale,
  items,
  storeName,
  className,
  autoPrint = false,
  patientName,
  exchange,
}: {
  sale: Sale;
  items: SaleItem[];
  storeName: string;
  className?: string;
  autoPrint?: boolean;
  /** The patient's name a pharmacy sale's prescription captured. */
  patientName?: string;
  /** The exchange it was made in (see useReceiptExchange). */
  exchange?: ReceiptExchange;
}) {
  const { print, printInWindow } = usePrintReceipt();
  return (
    <PrintAction
      className={className}
      autoPrint={autoPrint}
      run={() => print(sale, items, patientName, exchange)}
      runInWindow={() => printInWindow(sale, items, patientName, exchange)}
      fallback={
        <ShareReceiptButton
          sale={sale}
          items={items}
          storeName={storeName}
          patientName={patientName}
          exchange={exchange}
          className="w-full"
        />
      }
    />
  );
}
