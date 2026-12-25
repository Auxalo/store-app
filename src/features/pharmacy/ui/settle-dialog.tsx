"use client";

import { Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useProfile } from "@/auth/use-auth";
import { MoneyField } from "@/components/pos/money-field";
import { QtyField } from "@/components/shared/qty-field";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCommand } from "@/data/hooks";
import type { Batch, ReturnDoc, ReturnSettlementDoc } from "@/db/local/types";
import { useBatchesOf, useExpiryText, useShopToday } from "@/hooks/use-batches";
import { usePaymentMethods } from "@/hooks/use-payment-methods";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { replacementLanded } from "@/lib/company-returns";
import { formatExpiry } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { levelsOf } from "@/lib/packs";
import { cn } from "@/lib/utils";
import {
  type GridRow,
  newRow,
  type RowCheck,
  unitOfFactor,
} from "../core/purchase-rows";
import {
  afterSettlement,
  checkReplacement,
  replacementLineOf,
} from "../core/return-lines";
import { ShopProductSearch } from "./product-search";

/**
 * Settling a company return (plan §9.3): what the company gave for it, in any mix: taken off what
 * the shop owes the supplier, cash, other goods in place of these (they come into stock at their
 * share of the claim, with nothing owed for them), or nothing (written off). It may be settled in
 * parts: the return stays open until all of its value is accounted for.
 */
export function SettleDialog({
  ret,
  settlements,
  open,
  onClose,
}: {
  ret: ReturnDoc;
  settlements: ReturnSettlementDoc[];
  open: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("settleTitle", { no: ret.returnNo })}
      description={ret.companyName || ret.partyName}
      wide
    >
      {open ? (
        <SettleForm ret={ret} settlements={settlements} onDone={onClose} />
      ) : null}
    </ResponsiveDialog>
  );
}

const NO_BATCHES: Batch[] = [];

function SettleForm({
  ret,
  settlements,
  onDone,
}: {
  ret: ReturnDoc;
  settlements: ReturnSettlementDoc[];
  onDone: () => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  const tc = useTranslations("common");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const methods = usePaymentMethods();
  const { storeId } = useProfile();
  const today = useShopToday();
  const [credited, setCredited] = useState(0);
  const [cashBack, setCashBack] = useState(0);
  const [method, setMethod] = useState("cash");
  const [writeOff, setWriteOff] = useState(0);
  const [replacing, setReplacing] = useState(false);
  const [claim, setClaim] = useState<number | null>(null);
  const [rows, setRows] = useState<GridRow[]>([]);
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const ids = useRef({ id: newId(), operationId: newId() });

  const now = afterSettlement(ret, settlements, {});
  const money = credited + cashBack + writeOff;
  // The goods settle what is left unless the person says how much they are for.
  const replacementValue = replacing
    ? (claim ?? Math.max(0, now.remaining - money))
    : 0;
  const after = afterSettlement(ret, settlements, {
    credited,
    cashBack,
    writeOff,
    replacementValue,
  });
  const over = money + replacementValue - now.remaining;
  // The part no box accounts for yet, for the "the rest" buttons.
  const rest = Math.max(0, now.remaining - money - replacementValue);

  const productIds = useMemo(
    () => [...new Set(rows.map((r) => r.product.id))].sort(),
    [rows],
  );
  const batches = useBatchesOf(productIds);
  const checks = rows.map((r) =>
    checkReplacement(r, today, batches?.get(r.product.id) ?? NO_BATCHES),
  );
  const landed = replacementLanded(
    rows.map((r) => ({
      freeQty: r.qty,
      factor: r.factor,
      tp: r.unitCost ?? 0,
    })),
    replacementValue,
  );
  const goodsReady =
    !replacing ||
    (rows.length > 0 &&
      !!batches &&
      replacementValue > 0 &&
      checks.every((c) => !c.blocking));
  const canSave = !saving && money + replacementValue > 0 && goodsReady;

  async function save() {
    if (!canSave) return;
    setSaving(true);
    try {
      await run(
        "purchaseReturn.settle",
        {
          id: ids.current.id,
          returnId: ret.id,
          credited,
          cashBack,
          method,
          writeOff,
          ...(replacing
            ? {
                replacement: {
                  value: replacementValue,
                  date: today,
                  lines: rows.map((r, i) =>
                    replacementLineOf(storeId, r, checks[i]),
                  ),
                },
              }
            : {}),
          notes: notes.trim(),
        },
        { operationId: ids.current.operationId },
      );
      toast.success(t("settled"));
      onDone();
    } catch (error) {
      toast.error(refusal(error));
      setSaving(false);
    }
  }

  const amount = (
    label: string,
    value: number,
    set: (v: number) => void,
    testId: string,
  ) => (
    <Field>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={testId}>
          {label} ({f.symbol})
        </FieldLabel>
        {rest > 0 ? (
          <button
            type="button"
            className="text-xs font-medium text-primary hover:underline"
            onClick={() => set(value + rest)}
            data-testid={`${testId}-rest`}
          >
            {t("theRest", { value: f.money(rest) })}
          </button>
        ) : null}
      </div>
      <MoneyField
        id={testId}
        value={value === 0 ? null : value}
        onValue={(v) => set(v ?? 0)}
        data-testid={testId}
      />
    </Field>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <FieldGroup>
        <p className="flex items-center justify-between rounded-lg border bg-muted/30 p-2.5 text-sm">
          <span>{t("stillOwed")}</span>
          <span className="font-semibold" data-testid="settle-remaining">
            {f.money(now.remaining)}
          </span>
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          {amount(t("credited"), credited, setCredited, "settle-credited")}
          {amount(t("cashBack"), cashBack, setCashBack, "settle-cash")}
        </div>
        {cashBack > 0 ? (
          <Field>
            <FieldLabel>{t("method")}</FieldLabel>
            <Select value={method} onValueChange={setMethod}>
              <SelectTrigger className="w-full" data-testid="settle-method">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {methods.pickable(method).map((m) => (
                  <SelectItem key={m.code} value={m.code}>
                    {methods.name(m.code)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : null}

        <label
          htmlFor="settle-replace"
          className="flex items-center gap-2 text-sm font-medium"
        >
          <Checkbox
            id="settle-replace"
            checked={replacing}
            onCheckedChange={(v) => setReplacing(v === true)}
            data-testid="settle-replace"
          />
          {t("replacement")}
        </label>
        {replacing ? (
          <div
            className="flex flex-col gap-3 rounded-xl border p-3"
            data-testid="settle-replacement"
          >
            <p className="text-xs text-muted-foreground">
              {t("replacementHint")}
            </p>
            <Field>
              <FieldLabel htmlFor="settle-claim">
                {t("replacementValue")} ({f.symbol})
              </FieldLabel>
              <MoneyField
                id="settle-claim"
                value={replacementValue}
                onValue={setClaim}
                data-testid="settle-claim"
              />
            </Field>
            <ShopProductSearch
              onPick={(p) =>
                setRows((all) => [...all, newRow(newId(), p, "purchase")])
              }
              testId="replacement-search"
            />
            {rows.map((row, i) => (
              <ReplacementRow
                key={row.key}
                row={row}
                check={checks[i]}
                share={landed[i] ?? 0}
                onChange={(patch) =>
                  setRows((all) =>
                    all.map((r) =>
                      r.key === row.key ? { ...r, ...patch } : r,
                    ),
                  )
                }
                onRemove={() =>
                  setRows((all) => all.filter((r) => r.key !== row.key))
                }
              />
            ))}
          </div>
        ) : null}

        {amount(t("writeOff"), writeOff, setWriteOff, "settle-writeoff")}
        {writeOff > 0 ? (
          <p className="text-xs text-muted-foreground">{t("writeOffHint")}</p>
        ) : null}

        <Field>
          <FieldLabel htmlFor="settle-notes">{t("notes")}</FieldLabel>
          <Input
            id="settle-notes"
            value={notes}
            maxLength={300}
            onChange={(e) => setNotes(e.target.value)}
          />
        </Field>

        <p className="text-sm" data-testid="settle-after">
          {after.remaining > 0
            ? t("afterOpen", { value: f.money(after.remaining) })
            : over > 0
              ? t("afterOver", { value: f.money(over) })
              : t("afterSettled")}
        </p>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={onDone}>
            {tc("cancel")}
          </Button>
          <Button type="submit" disabled={!canSave} data-testid="settle-save">
            {tc("save")}
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
}

/** One medicine the company gave in place of the returned goods. */
function ReplacementRow({
  row,
  check,
  share,
  onChange,
  onRemove,
}: {
  row: GridRow;
  check: RowCheck;
  share: number;
  onChange: (patch: Partial<GridRow>) => void;
  onRemove: () => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  const tg = useTranslations("pharmacy.purchase");
  const tp = useTranslations("purchases");
  const f = useFormat();
  const expiryText = useExpiryText();
  const { name: unitName } = useUnits();
  const levels = levelsOf(row.product);
  const label = "flex min-w-0 flex-col gap-1 text-xs text-muted-foreground";
  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg border p-2.5",
        check.blocking && "border-destructive/50",
      )}
      data-testid="replacement-row"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-sm font-medium">
          {row.product.name}
        </p>
        <span className="shrink-0 text-xs text-muted-foreground">
          {t("share", { value: f.money(share) })}
        </span>
        <button
          type="button"
          onClick={onRemove}
          aria-label={t("removeLine")}
          className="text-muted-foreground hover:text-destructive"
        >
          <Trash2 className="size-4" aria-hidden />
        </button>
      </div>
      {levels.length > 1 ? (
        <div className="flex flex-wrap gap-1">
          {levels.map((l) => (
            <button
              key={l.base}
              type="button"
              aria-pressed={l.base === row.factor}
              onClick={() =>
                onChange({
                  factor: l.base,
                  // The TP follows the level it is typed for.
                  unitCost:
                    row.unitCost === null
                      ? null
                      : Math.round((row.unitCost / row.factor) * l.base),
                })
              }
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-xs",
                l.base === row.factor
                  ? "border-primary bg-primary text-primary-foreground"
                  : "hover:bg-muted",
              )}
            >
              {unitName(l.unit)}
            </button>
          ))}
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <div className={label}>
          <span>{tp("qty")}</span>
          <QtyField
            aria-label={tp("qty")}
            className="h-9"
            value={row.qty}
            unit={unitOfFactor(row)}
            min={0}
            onValue={(qty) => onChange({ qty })}
            data-testid="replacement-qty"
          />
        </div>
        <div className={label}>
          <span>{tg("tp")}</span>
          <MoneyField
            aria-label={tg("tp")}
            className="h-9"
            value={row.unitCost}
            onValue={(unitCost) => onChange({ unitCost })}
            data-testid="replacement-tp"
          />
        </div>
        {row.product.trackBatch ? (
          <>
            <div className={label}>
              <span>{tg("expiry")}</span>
              <Input
                aria-label={tg("expiry")}
                className="h-9 font-mono"
                placeholder="MM/YY"
                value={row.noExpiry ? "" : row.expiryText}
                disabled={row.noExpiry}
                onChange={(e) =>
                  onChange({
                    expiryText: e.target.value,
                    expiryConfirmed: false,
                  })
                }
                aria-invalid={!!check.expiryIssue}
                data-testid="replacement-expiry"
              />
              {check.expiryIssue ? (
                <span className="text-destructive">
                  {tg(`expiryIssue.${check.expiryIssue}`)}
                </span>
              ) : check.shortExpiry && check.expiry ? (
                <span className="text-amber-700">
                  {tg("shortExpiry", { date: expiryText(check.expiry) })}
                </span>
              ) : null}
            </div>
            <div className={label}>
              <span>{tg("batchNo")}</span>
              <Input
                aria-label={tg("batchNo")}
                className="h-9 font-mono uppercase"
                value={row.batchNo}
                maxLength={40}
                onChange={(e) =>
                  onChange({
                    batchNo: e.target.value.toUpperCase(),
                    expiryConfirmed: false,
                  })
                }
                data-testid="replacement-batch"
              />
            </div>
            <div className={label}>
              <span>
                {tg("mrp")}
                {row.mrpPer > 1
                  ? ` / ${unitName(
                      levels.find((l) => l.base === row.mrpPer)?.unit ??
                        row.product.unit,
                    )}`
                  : ""}
              </span>
              <MoneyField
                aria-label={tg("mrp")}
                className="h-9"
                value={row.mrp}
                onValue={(mrp) => onChange({ mrp, mrpConfirmed: false })}
                aria-invalid={check.mrpFar}
                data-testid="replacement-mrp"
              />
            </div>
          </>
        ) : null}
      </div>
      {row.product.trackBatch ? (
        <label
          htmlFor={`replacement-no-expiry-${row.key}`}
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Checkbox
            id={`replacement-no-expiry-${row.key}`}
            checked={row.noExpiry}
            onCheckedChange={(v) =>
              onChange({ noExpiry: v === true, expiryConfirmed: false })
            }
          />
          {tg("noExpiry")}
        </label>
      ) : null}
      {check.mismatch ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
          <span className="min-w-0 flex-1">
            {tg("expiryMismatch", {
              batch: check.mismatch.batchNo,
              date: expiryText(check.mismatch.expiry),
            })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              onChange({
                expiryText: formatExpiry(check.mismatch?.expiry ?? ""),
                noExpiry: formatExpiry(check.mismatch?.expiry ?? "") === "",
              })
            }
          >
            {tg("useRecorded", { date: expiryText(check.mismatch.expiry) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => onChange({ expiryConfirmed: true })}
          >
            {tg("keepMine")}
          </Button>
        </div>
      ) : null}
      {check.mrpFar ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={() => onChange({ mrpConfirmed: true })}
          data-testid="replacement-mrp-ok"
        >
          {tg("mrpConfirm")}
        </Button>
      ) : null}
    </div>
  );
}
