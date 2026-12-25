"use client";

import { ArrowLeftRight, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { refusalCode } from "@/components/returns/void-reason";
import { useRefusalText } from "@/components/shared/refusal-text";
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
import { useCommand } from "@/data/hooks";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { useCart } from "@/stores/cart";

/**
 * The goods coming back in exchange for what is in the cart (plan §8.7), above the cart's lines.
 * Taking the exchange off leaves an ordinary sale; when the return was saved already (online, the
 * new sale failed after it), or may have been (no answer came), it is cancelled first.
 */
export function ExchangeStrip({ disabled }: { disabled: boolean }) {
  const t = useTranslations("pharmacy.exchange");
  const tc = useTranslations("common");
  const f = useFormat();
  const { name: unitName } = useUnits();
  const run = useCommand();
  const refusal = useRefusalText();
  const exchange = useCart((s) => s.exchange);
  const setExchange = useCart((s) => s.setExchange);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!exchange) return null;

  async function undo() {
    if (!exchange) return;
    setBusy(true);
    try {
      try {
        await run("return.void", {
          id: exchange.ret.id,
          reason: t("undoNote"),
        });
      } catch (error) {
        // It never reached the server: there is nothing to cancel.
        if (exchange.returned || refusalCode(error) !== "NOT_FOUND")
          throw error;
      }
      setExchange(null);
      setAsking(false);
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-2.5 text-sm"
      data-testid="exchange-strip"
    >
      <div className="flex items-start gap-2">
        <ArrowLeftRight
          className="mt-0.5 size-4 shrink-0 text-sky-700 dark:text-sky-400"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {t("from", { invoice: exchange.invoiceNo })}
          </p>
          <p className="text-xs text-muted-foreground">
            {exchange.ret.lines
              .map(
                (l) =>
                  `${l.productName} × ${f.qty(l.qty)} ${unitName(l.unit as never)}`,
              )
              .join(", ")}
          </p>
          {exchange.returned ? (
            <p
              className="mt-1 text-xs text-amber-700"
              data-testid="exchange-returned"
            >
              {t("alreadyBack")}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          className="text-muted-foreground hover:text-destructive disabled:opacity-40"
          aria-label={t("cancel")}
          disabled={disabled}
          onClick={() =>
            exchange.returned || exchange.sent
              ? setAsking(true)
              : setExchange(null)
          }
          data-testid="exchange-cancel"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <AlertDialog
        open={asking}
        onOpenChange={(open) => !open && setAsking(false)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("cancel")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(exchange.returned ? "undoBody" : "undoUnsureBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void undo();
              }}
            >
              {t("cancel")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
