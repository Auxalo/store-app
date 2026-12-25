"use client";

import { Ban, HandCoins, Printer } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { VoidReturnDialog } from "@/components/returns/void-return-dialog";
import { BackLink } from "@/components/shared/back-link";
import { ListError } from "@/components/shared/load-more";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useCommand, useRecord } from "@/data/hooks";
import type { ReturnDoc, ReturnSettlementDoc } from "@/db/local/types";
import { useBatchesOf, useExpiryText } from "@/hooks/use-batches";
import { usePaymentMethods } from "@/hooks/use-payment-methods";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { companyReturnState, isSettlementDoc } from "@/lib/company-returns";
import { printElementA4InWindow } from "@/lib/print/print-window";
import { cn } from "@/lib/utils";
import { SettleDialog } from "./settle-dialog";

/**
 * One company return (plan §9.3): what went back and why, what the company has given for it so far
 * and what is still owed; settle it (in parts), cancel a settlement keyed in wrong, or cancel the
 * return. A settlement's id opens the return it settles (a supplier's statement links to those).
 */
export function CompanyReturnViewScreen() {
  const t = useTranslations("pharmacy.companyReturns");
  const tr = useTranslations("returns");
  const f = useFormat();
  const expiryText = useExpiryText();
  const { name: unitName } = useUnits();
  const { role, storeName } = useProfile();
  const id = useSearchParams().get("id") ?? "";
  const asked = useRecord("returns", id);
  const returnId = isSettlementDoc(asked.record)
    ? (asked.record as unknown as ReturnSettlementDoc).returnId
    : id;
  const loaded = useRecord("returns", returnId);
  const [settling, setSettling] = useState(false);
  const [cancelling, setCancelling] = useState<ReturnDoc | null>(null);
  const [undoing, setUndoing] = useState<ReturnSettlementDoc | null>(null);
  const printRef = useRef<HTMLDivElement>(null);

  const ret = loaded.record as unknown as ReturnDoc | undefined;
  const productIds = useMemo(
    () => [...new Set((ret?.lines ?? []).map((l) => l.productId))].sort(),
    [ret?.lines],
  );
  const batchesOf = useBatchesOf(productIds);
  const batches = useMemo(
    () =>
      new Map(
        [...(batchesOf?.values() ?? [])].flat().map((b) => [b.id, b] as const),
      ),
    [batchesOf],
  );

  if (loaded.status === "loading")
    return <Skeleton className="mx-auto h-72 w-full max-w-2xl" />;
  if (loaded.status === "error")
    return <ListError onRetry={() => window.location.reload()} />;
  if (!ret || loaded.status === "missing" || ret.kind !== "purchase")
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {t("notFound")}
      </p>
    );

  const later = ret.settlement === "later";
  const settlements = (loaded.extra.settlements ??
    []) as unknown as ReturnSettlementDoc[];
  const state = companyReturnState(ret, settlements);
  const voided = state.status === "voided";
  const row = "flex items-start justify-between gap-4 py-1.5 text-sm";

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <BackLink href="/pharmacy/returns" label={t("title")} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold" data-testid="return-no">
            {ret.returnNo}{" "}
            {later ? (
              <Badge
                variant={
                  voided
                    ? "destructive"
                    : state.status === "settled"
                      ? "secondary"
                      : "outline"
                }
                className="align-middle"
                data-testid="return-status"
              >
                {t(`status.${state.status}`)}
              </Badge>
            ) : voided ? (
              <Badge variant="destructive">{t("status.voided")}</Badge>
            ) : null}
          </h2>
          <p className="text-sm text-muted-foreground">
            {f.dateTime(ret.createdAt)}
            {ret.voidReason ? ` · ${ret.voidReason}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() =>
              printRef.current && printElementA4InWindow(printRef.current)
            }
            data-testid="print-return"
          >
            <Printer aria-hidden />
            {t("print")}
          </Button>
          {later && state.status === "open" ? (
            <Button
              onClick={() => setSettling(true)}
              data-testid="settle-return"
            >
              <HandCoins aria-hidden />
              {t("settle")}
            </Button>
          ) : null}
        </div>
      </div>

      <div ref={printRef} className="flex flex-col gap-4">
        <div className="hidden print:block">
          <p className="text-base font-bold">{storeName}</p>
          <p className="text-base font-bold">
            {t("title")} · {ret.returnNo}
          </p>
          <p className="text-sm">{f.dateTime(ret.createdAt)}</p>
        </div>
        <Card>
          <CardContent>
            <dl className="divide-y">
              {ret.companyName ? (
                <div className={row}>
                  <dt className="text-muted-foreground">{t("company")}</dt>
                  <dd className="text-end font-medium">{ret.companyName}</dd>
                </div>
              ) : null}
              <div className={row}>
                <dt className="text-muted-foreground">{t("supplier")}</dt>
                <dd className="text-end font-medium">
                  {ret.partyId ? (
                    <Link
                      href={`/suppliers/view?id=${encodeURIComponent(ret.partyId)}`}
                      className="hover:underline"
                    >
                      {ret.partyName}
                    </Link>
                  ) : (
                    ret.partyName
                  )}
                </dd>
              </div>
              {ret.repName ? (
                <div className={row}>
                  <dt className="text-muted-foreground">{t("repName")}</dt>
                  <dd className="text-end font-medium">{ret.repName}</dd>
                </div>
              ) : null}
              {ret.slipNo ? (
                <div className={row}>
                  <dt className="text-muted-foreground">{t("slipNo")}</dt>
                  <dd className="text-end font-medium">{ret.slipNo}</dd>
                </div>
              ) : null}
              {ret.notes ? (
                <div className={row}>
                  <dt className="text-muted-foreground">{t("notes")}</dt>
                  <dd className="text-end font-medium">{ret.notes}</dd>
                </div>
              ) : null}
            </dl>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("goods")}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y" data-testid="return-goods">
              {ret.lines.map((l) => {
                const batch = l.batchId ? batches.get(l.batchId) : undefined;
                return (
                  <li
                    key={`${l.itemIndex}:${l.batchId ?? ""}`}
                    className="flex items-start justify-between gap-3 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="font-medium">{l.productName}</p>
                      <p className="text-xs text-muted-foreground">
                        {[
                          batch?.batchNo,
                          batch ? expiryText(batch.expiry) : "",
                          `${f.qty(l.qty)} ${unitName(l.unit)}`,
                          l.reason ? t(`reasons.${l.reason}` as never) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <span className="shrink-0 font-semibold">
                      {f.money(l.amount ?? 0)}
                    </span>
                  </li>
                );
              })}
            </ul>
            <p className="mt-2 flex justify-between border-t pt-2 text-sm font-semibold">
              <span>{t("value")}</span>
              <span>{f.money(ret.total)}</span>
            </p>
          </CardContent>
        </Card>
        {/* For the representative who takes the goods. */}
        <p className="mt-10 hidden justify-between text-sm print:flex">
          <span>{t("signShop")}: ____________________</span>
          <span>{t("signRep")}: ____________________</span>
        </p>
      </div>

      {later && !voided ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("settlements")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <dl className="grid grid-cols-3 gap-2 text-center text-sm">
              <div>
                <dt className="text-xs text-muted-foreground">
                  {t("recovered")}
                </dt>
                <dd className="font-semibold" data-testid="return-recovered">
                  {f.money(state.recovered)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">
                  {t("writtenOff")}
                </dt>
                <dd className="font-semibold">{f.money(state.writtenOff)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">
                  {t("stillOwed")}
                </dt>
                <dd
                  className={cn(
                    "font-semibold",
                    state.remaining > 0 && "text-amber-600",
                  )}
                  data-testid="return-remaining"
                >
                  {f.money(state.remaining)}
                </dd>
              </div>
            </dl>
            {settlements.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t("noSettlements")}
              </p>
            ) : (
              <ul className="divide-y border-t" data-testid="settlements">
                {settlements.map((s) => (
                  <SettlementRow
                    key={s.id}
                    settlement={s}
                    onUndo={() => setUndoing(s)}
                  />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : null}

      {!voided && can(role, "sale.void") ? (
        state.activeSettlements > 0 ? (
          <p className="text-xs text-muted-foreground">
            {t("voidBlockedHint")}
          </p>
        ) : (
          <Button
            variant="ghost"
            className="self-start text-destructive"
            onClick={() => setCancelling(ret)}
            data-testid="cancel-company-return"
          >
            <Ban aria-hidden />
            {tr("cancelReturn")}
          </Button>
        )
      ) : null}

      <SettleDialog
        ret={ret}
        settlements={settlements}
        open={settling}
        onClose={() => setSettling(false)}
      />
      <VoidReturnDialog ret={cancelling} onClose={() => setCancelling(null)} />
      <VoidSettlementDialog
        settlement={undoing}
        onClose={() => setUndoing(null)}
      />
    </div>
  );
}

function SettlementRow({
  settlement: s,
  onUndo,
}: {
  settlement: ReturnSettlementDoc;
  onUndo: () => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  const f = useFormat();
  const methods = usePaymentMethods();
  const voided = s.status === "voided";
  return (
    <li
      className="flex items-start justify-between gap-3 py-2 text-sm"
      data-testid="settlement"
    >
      <div className={cn("min-w-0", voided && "opacity-60")}>
        <p className="text-xs text-muted-foreground">
          {f.dateTime(s.createdAt)}
          {voided ? (
            <Badge variant="destructive" className="ms-2">
              {t("status.voided")}
            </Badge>
          ) : null}
        </p>
        <ul className={cn(voided && "line-through")}>
          {s.credited > 0 ? (
            <li>
              {t("credited")}: {f.money(s.credited)}
            </li>
          ) : null}
          {s.cashBack > 0 ? (
            <li>
              {t("cashBack")} ({methods.name(s.method)}): {f.money(s.cashBack)}
            </li>
          ) : null}
          {s.replacementValue > 0 ? (
            <li>
              {s.replacementPurchaseId ? (
                <Link
                  href={`/purchases/view?id=${encodeURIComponent(s.replacementPurchaseId)}`}
                  className="text-primary hover:underline"
                >
                  {t("replacement")}
                </Link>
              ) : (
                t("replacement")
              )}
              : {f.money(s.replacementValue)}
            </li>
          ) : null}
          {s.writeOff > 0 ? (
            <li>
              {t("writeOff")}: {f.money(s.writeOff)}
            </li>
          ) : null}
        </ul>
        {s.notes || s.voidReason ? (
          <p className="text-xs text-muted-foreground">
            {[s.notes, s.voidReason].filter(Boolean).join(" · ")}
          </p>
        ) : null}
      </div>
      {voided ? null : (
        <Button
          variant="ghost"
          size="sm"
          className="h-8 shrink-0 text-destructive"
          onClick={onUndo}
          data-testid="void-settlement"
        >
          <Ban aria-hidden />
          {t("settleVoid")}
        </Button>
      )}
    </li>
  );
}

/** Cancels a settlement keyed in wrong, saying what goes back. The return is then open again. */
function VoidSettlementDialog({
  settlement: s,
  onClose,
}: {
  settlement: ReturnSettlementDoc | null;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  const tc = useTranslations("common");
  const tr = useTranslations("returns");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => {
    setReason("");
    onClose();
  };

  async function cancel() {
    if (!s) return;
    setBusy(true);
    try {
      await run("purchaseReturn.settleVoid", {
        settleId: s.id,
        reason: reason.trim(),
      });
      toast.success(t("settleVoided"));
      close();
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AlertDialog open={s !== null} onOpenChange={(open) => !open && close()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("settleVoidTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("settleVoidBody")}</AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="list-disc space-y-1 ps-5 text-sm">
          {s && s.credited > 0 ? (
            <li>
              {t("undoCredit", {
                name: s.partyName,
                value: f.money(s.credited),
              })}
            </li>
          ) : null}
          {s && s.cashBack > 0 ? (
            <li>{t("undoCash", { value: f.money(s.cashBack) })}</li>
          ) : null}
          {s && s.replacementValue > 0 ? <li>{t("undoGoods")}</li> : null}
        </ul>
        <Input
          value={reason}
          maxLength={200}
          onChange={(e) => setReason(e.target.value)}
          placeholder={tr("voidReason")}
          aria-label={tr("voidReason")}
        />
        <AlertDialogFooter>
          <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              void cancel();
            }}
            data-testid="void-settlement-confirm"
          >
            {t("settleVoid")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
