"use client";

import { AlertTriangle, Clock, Layers, Pin } from "lucide-react";
import { useTranslations } from "next-intl";
import type { CompletePending } from "@/components/pos/use-complete-sale";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import type { Batch } from "@/db/local/types";
import { useExpiryText } from "@/hooks/use-batches";
import { usePackQty } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { fefoCompare } from "@/lib/batches";
import { clearanceBpOf } from "@/lib/clearance";
import { expiryState, formatExpiry } from "@/lib/expiry";
import { mrpOf } from "@/lib/packs";
import { cn } from "@/lib/utils";
import { useActiveUser } from "@/stores/active-user";
import { type CartLine, useCart } from "@/stores/cart";

/**
 * The batch side of a cart line (pharmacy): which batch it comes from (batch no. · MM/YY, amber
 * when it expires within 90 days), and what the allocation says about it. Only rendered for a
 * line of a product that keeps batches, so a grocery's counter never loads this.
 */
export function LineBatchInfo({
  line,
  batches,
  today,
  disabled,
  onChoose,
}: {
  line: CartLine;
  batches: Batch[] | undefined;
  today: string;
  disabled: boolean;
  onChoose: () => void;
}) {
  const t = useTranslations("pharmacy.pos");
  const tu = useTranslations("units");
  const f = useFormat();
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  // A part of a split unit is not a whole one of the line's level: shown in packs ("২ পাতা").
  const partText = (qty: number) =>
    line.pack
      ? packQty(qty, {
          unit: line.pack.baseUnit,
          packs: line.pack.levels.filter((v) => v.base > 1),
        })
      : packQty(qty, { unit: line.unit });
  const byId = new Map((batches ?? []).map((b) => [b.id, b]));
  const parts = line.batches ?? [];
  const notice = line.alloc;
  const clearanceOf = (batchId: string | null) => {
    const b = batchId ? byId.get(batchId) : undefined;
    return b ? clearanceBpOf(b, today) : 0;
  };
  // Some of it is clearance stock and some is not: the line gets no clearance as it stands.
  const partClearance =
    !line.clearanceBp && parts.some((p) => clearanceOf(p.batchId) > 0);
  return (
    <div className="mt-1.5 flex flex-col gap-1" data-testid="line-batches">
      <div className="flex flex-wrap items-center gap-1">
        {parts.map((part) => {
          const b = part.batchId ? byId.get(part.batchId) : undefined;
          const expiry = part.expiry ?? b?.expiry;
          const state = expiry ? expiryState(expiry, today) : "none";
          const clearance = clearanceOf(part.batchId);
          const label = part.batchId
            ? [
                part.batchNo ?? b?.batchNo,
                expiry && formatExpiry(expiry) ? expiryText(expiry) : "",
              ]
                .filter(Boolean)
                .join(" · ") || t("noBatchNo")
            : t("noBatch");
          return (
            <button
              key={part.batchId ?? "pool"}
              type="button"
              disabled={disabled}
              onClick={onChoose}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] transition-colors hover:bg-muted disabled:opacity-50",
                state === "near" &&
                  "border-amber-500/60 bg-amber-500/10 text-amber-700 dark:text-amber-400",
                state === "expired" &&
                  "border-destructive/60 bg-destructive/10 text-destructive",
              )}
              data-testid="batch-tag"
              data-state={state}
            >
              {line.pinnedBatchId && part.batchId === line.pinnedBatchId ? (
                <Pin className="size-3" aria-label={t("pinned")} />
              ) : null}
              {label}
              {clearance > 0 ? (
                <span
                  className="font-sans font-semibold text-emerald-700 dark:text-emerald-400"
                  data-testid="batch-clearance"
                >
                  −{f.number(clearance / 100)}%
                </span>
              ) : null}
              {parts.length > 1 ? (
                <span className="text-muted-foreground">
                  ({partText(part.qty)})
                </span>
              ) : null}
            </button>
          );
        })}
        <button
          type="button"
          disabled={disabled}
          onClick={onChoose}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-primary hover:underline disabled:opacity-50"
          data-testid="choose-batch"
        >
          <Layers className="size-3" aria-hidden />
          {t("chooseBatch")}
        </button>
      </div>
      {notice?.blocked ? (
        <p
          className="flex items-start gap-1 text-xs text-destructive"
          role="alert"
          data-testid="line-blocked"
        >
          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
          {notice.blocked === "onlyExpired"
            ? t("onlyExpired")
            : notice.blocked === "pinnedExpired"
              ? t("expiredCannotSell")
              : notice.blocked === "boxSize"
                ? t("boxSize")
                : t("pinnedUnavailable")}
        </p>
      ) : null}
      {notice?.splitNotice ? (
        <p className="text-xs text-amber-600" data-testid="split-notice">
          {t("splitNotice", { unit: tu(line.unit as never) })}
        </p>
      ) : null}
      {partClearance ? (
        <p className="text-xs text-amber-600" data-testid="part-clearance">
          {t("partClearance")}
        </p>
      ) : null}
      {notice?.pinnedShort ? (
        <p className="text-xs text-amber-600" data-testid="pinned-short">
          {t("pinnedShort")}
        </p>
      ) : null}
      {notice?.needsManager ? (
        <p className="text-xs text-amber-600" data-testid="needs-manager">
          {t("needsManager")}
        </p>
      ) : null}
      {line.priceUp !== undefined ? (
        <p className="text-xs text-amber-600" data-testid="price-up">
          {t("priceUpHint", { value: f.money(line.priceUp) })}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Choosing the batch a line is sold from (Alt+B or a tap on its tag): first expiry first by
 * default, or one batch (pinned). Expired and set-aside batches are listed but cannot be chosen.
 */
export function BatchPickerDialog({
  line,
  batches,
  today,
  product,
  onClose,
}: {
  line: CartLine | null;
  batches: Batch[] | undefined;
  today: string;
  product?: { unit: CartLine["unit"]; packs?: CartLine["pack"] } | null;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.pos");
  const f = useFormat();
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  const setPin = useCart((s) => s.setPin);
  const list = [...(batches ?? [])]
    .filter((b) => b.status !== "merged" && b.qty !== 0)
    .sort(fefoCompare);
  // A box line takes only batches bought in this box size (plan 1C §4b): another box size is
  // sold in strips ("এই ব্যাচে বক্স = ৫×১০ — পাতায় বিক্রি করুন").
  const factor = line?.factor ?? 1;
  const levels = line?.pack?.levels ?? [];
  const boxLine = levels.some((l) => l.unit === "box" && l.base === factor);
  const stripBase = levels.find((l) => l.unit === "strip")?.base ?? 0;
  const otherBox = (b: Batch) =>
    boxLine && b.boxBase && b.boxBase !== factor ? b.boxBase : null;
  const boxText = (boxBase: number) =>
    stripBase > 1 && boxBase % stripBase === 0
      ? `${f.integer(boxBase / stripBase)}×${f.integer(stripBase)}`
      : f.integer(boxBase);
  const choose = (batchId: string | null) => {
    if (line) setPin(line.key, batchId);
    onClose();
  };
  const qtyText = (qty: number) =>
    line?.pack
      ? packQty(qty, {
          unit: line.pack.baseUnit,
          packs: line.pack.levels.filter((v) => v.base > 1),
        })
      : product
        ? packQty(qty, { unit: product.unit })
        : f.qty(qty);
  return (
    <ResponsiveDialog
      open={!!line}
      onOpenChange={(open) => !open && onClose()}
      title={t("chooseBatch")}
      description={line?.productName}
    >
      <ul className="flex flex-col gap-1.5" data-testid="batch-picker">
        <li>
          <button
            type="button"
            onClick={() => choose(null)}
            className={cn(
              "w-full rounded-lg border p-2.5 text-start text-sm hover:bg-muted",
              !line?.pinnedBatchId && "border-primary bg-primary/5",
            )}
            data-testid="batch-auto"
          >
            {t("autoBatch")}
          </button>
        </li>
        {list.map((b) => {
          const state = expiryState(b.expiry, today);
          const expired = state === "expired";
          const setAside = b.status !== "active";
          const wrongBox = otherBox(b);
          const sellable = !expired && !setAside && b.qty > 0 && !wrongBox;
          const anchor = mrpOf(b);
          const clearance = clearanceBpOf(b, today);
          return (
            <li key={b.id}>
              <button
                type="button"
                disabled={!sellable}
                onClick={() => choose(b.id)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-lg border p-2.5 text-start text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60",
                  line?.pinnedBatchId === b.id && "border-primary bg-primary/5",
                )}
                data-testid="batch-option"
                data-batch-id={b.id}
              >
                <span className="min-w-0 flex-1">
                  <span className="block font-mono font-medium">
                    {b.batchNo || t("noBatchNo")}
                  </span>
                  <span
                    className={cn(
                      "block text-xs text-muted-foreground",
                      state === "near" && "text-amber-600",
                      expired && "text-destructive",
                    )}
                  >
                    {formatExpiry(b.expiry)
                      ? `${t("expiryShort")} ${expiryText(b.expiry)}`
                      : expiryText(b.expiry)}
                    {" · "}
                    {qtyText(b.qty)}
                    {anchor ? ` · ${t("mrp")} ${f.money(anchor.mrp)}` : ""}
                  </span>
                  {clearance > 0 ? (
                    <span className="block text-xs font-medium text-emerald-700 dark:text-emerald-400">
                      {t("clearanceOff", { value: f.number(clearance / 100) })}
                    </span>
                  ) : null}
                  {expired ? (
                    <span className="block text-xs font-medium text-destructive">
                      {t("expiredCannotSell")}
                    </span>
                  ) : setAside ? (
                    <span className="block text-xs font-medium text-muted-foreground">
                      {t("setAside")}
                    </span>
                  ) : wrongBox ? (
                    <span
                      className="block text-xs font-medium text-amber-600"
                      data-testid="batch-box-size"
                    >
                      {t("boxSizeBatch", { box: boxText(wrongBox) })}
                    </span>
                  ) : null}
                </span>
                {line?.pinnedBatchId === b.id ? (
                  <Pin className="size-4 text-primary" aria-hidden />
                ) : null}
              </button>
            </li>
          );
        })}
        {batches && list.length === 0 ? (
          <li className="py-3 text-center text-sm text-muted-foreground">
            {t("noBatches")}
          </li>
        ) : null}
      </ul>
    </ResponsiveDialog>
  );
}

/** What the cashier must answer before the sale goes on: a manager's PIN, or higher prices. */
export function CompleteQuestion({
  pending,
  onAnswer,
}: {
  pending: CompletePending | null;
  onAnswer: (accept: boolean) => void;
}) {
  const t = useTranslations("pharmacy.pos");
  const tc = useTranslations("common");
  const f = useFormat();
  const lock = useActiveUser((s) => s.lock);
  // The Rx sheet is the pharmacy counter's own (src/features/pharmacy/ui/counter).
  if (!pending || pending.kind === "rx") return null;
  if (pending.kind === "manager" || pending.kind === "cap") {
    const cap = pending.kind === "cap";
    return (
      <ResponsiveDialog
        open
        onOpenChange={(open) => !open && onAnswer(false)}
        title={cap ? t("capTitle") : t("managerTitle")}
      >
        <div
          className="flex flex-col gap-3"
          data-testid={cap ? "cap-needs-manager" : "manager-needed"}
        >
          <p className="text-sm text-muted-foreground">
            {cap ? t("capBody") : t("managerBody")}
          </p>
          {cap && pending.given > pending.limit ? (
            <p className="text-sm" data-testid="cap-amounts">
              {t("capAmounts", {
                given: f.money(pending.given),
                limit: f.money(pending.limit),
              })}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" onClick={() => onAnswer(false)}>
              {tc("cancel")}
            </Button>
            <Button
              onClick={() => {
                onAnswer(false);
                // The existing PIN switch: a manager unlocks, the cart stays as it is.
                lock();
              }}
              data-testid="manager-switch"
            >
              {t("managerSwitch")}
            </Button>
          </div>
        </div>
      </ResponsiveDialog>
    );
  }
  return (
    <ResponsiveDialog
      open
      onOpenChange={(open) => !open && onAnswer(false)}
      title={t("priceTitle")}
    >
      <div className="flex flex-col gap-3" data-testid="price-changed">
        <p className="text-sm text-muted-foreground">{t("priceBody")}</p>
        <ul className="flex flex-col gap-1 text-sm">
          {pending.lines.map((l) => (
            <li key={l.key} className="flex justify-between gap-2">
              <span className="truncate">{l.name}</span>
              <span className="shrink-0 font-medium">
                {f.money(l.from)} → {f.money(l.to)}
              </span>
            </li>
          ))}
        </ul>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => onAnswer(false)}>
            {tc("cancel")}
          </Button>
          <Button onClick={() => onAnswer(true)} data-testid="price-accept">
            {t("priceAccept")}
          </Button>
        </div>
      </div>
    </ResponsiveDialog>
  );
}

/** "ফোনের তারিখ/সময় ঠিক করুন": batch sales are refused while the phone's clock is wrong. */
export function ClockBanner() {
  const t = useTranslations("pharmacy.pos");
  return (
    <div
      className="mb-2 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-sm text-destructive"
      role="alert"
      data-testid="clock-banner"
    >
      <Clock className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        <span className="font-semibold">{t("clockProblem")}</span>{" "}
        {t("clockBanner")}
      </span>
    </div>
  );
}
