"use client";

import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { QtyField } from "@/components/shared/qty-field";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useCommand, useRecord } from "@/data/hooks";
import type { Product } from "@/db/local/types";
import { useBusinessType } from "@/hooks/use-business-type";
import { usePackQty, useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { newId } from "@/lib/ids";
import { type Level, levelsOf, mayHaveLevels } from "@/lib/packs";
import {
  creditShare,
  lineNets,
  refundFor,
  returnedQuantities,
  type SettleMode,
  splitFor,
} from "@/lib/refund";
import { cn } from "@/lib/utils";
import { returnTotal } from "@/schemas/return";

interface Candidate {
  itemIndex: number;
  productId: string;
  productName: string;
  productNameBn: string;
  unit: Parameters<typeof QtyField>[0]["unit"];
  /** Base units in one of the sold unit (a strip of 10: 10); 1 for everything sold in its own unit. */
  factor: number;
  /** What can still come back, in milli BASE units (= milli-units when the factor is 1). */
  remaining: number;
  /** Refund per 1 of the sold unit (the price, or for a purchase the cost). */
  amount: number;
  /** A sale: what the customer really paid for the whole line, and how much of it came back before. */
  net: number;
  /** Sold and returned before, in milli base units. */
  itemQty: number;
  returnedBefore: number;
}

/** What the person is returning of a line: a quantity in the unit they chose (any level). */
interface Pick {
  /** Milli-units of the chosen unit. */
  qty: number;
  /** Base units in one of it; absent = the unit the line was sold in. */
  factor?: number;
  unit?: Candidate["unit"];
}

const factorOf = (c: Candidate, pick?: Pick) => pick?.factor ?? c.factor;
/** Milli base units a pick brings back. */
const baseOf = (c: Candidate, pick?: Pick) =>
  (pick?.qty ?? 0) * factorOf(c, pick);

type Kind = "sale" | "purchase";

/**
 * Takes goods back against an invoice. It only offers what has not been returned yet, never
 * changes the original sale or purchase, and records the return as its own document.
 */
export function ReturnDialog({
  kind,
  refId,
  open,
  onClose,
}: {
  kind: Kind;
  refId: string;
  open: boolean;
  onClose: () => void;
}) {
  const t = useTranslations();
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();

  // The invoice with its lines, and the returns already made against it (same shape in both modes).
  const loaded = useRecord(
    kind === "sale" ? "sales" : "purchases",
    open ? refId : null,
  );
  const data = useMemo(() => {
    const parent = loaded.record as unknown as
      | (Record<string, unknown> & { items?: Array<Record<string, unknown>> })
      | undefined;
    if (!parent) return null;
    const items = parent.items ?? [];
    const factors = items.map((item) => ({
      factor: kind === "sale" ? Number(item.factor ?? 1) || 1 : 1,
    }));
    // What came back already, in base units (an older return without a level counts in the line's).
    const returned = returnedQuantities(
      (loaded.extra.returns ?? [])
        .filter((r) => r.kind === kind && r.status !== "voided")
        .map((r) => ({
          lines: (r.lines ?? []) as Array<{
            itemIndex: number;
            qty: number;
            factor?: number;
            qtyBase?: number;
          }>,
        })),
      factors,
    );
    const partyId =
      kind === "sale"
        ? (parent.customerId as string | null)
        : (parent.supplierId as string | null);
    // What each line of a sale really cost, after its discount and its share of the bill discount.
    const nets =
      kind === "sale"
        ? lineNets(
            items.map((item) => ({
              qty: Number(item.qty),
              unitPrice: Number(item.unitPrice),
              discount: Number(item.discount ?? 0),
              taxRate: Number(item.taxRate ?? 0),
            })),
            Number(parent.discount ?? 0),
            parent.taxInclusive === false,
            // The bill's rounding is shared over the lines, so a full return gives back what was paid.
            Number(parent.rounding ?? 0),
          )
        : [];
    const candidates: Candidate[] = items.map((item, itemIndex) => ({
      itemIndex,
      productId: String(item.productId),
      productName: String(item.productName),
      productNameBn: String(item.productNameBn ?? ""),
      unit: item.unit as Candidate["unit"],
      factor: factors[itemIndex].factor,
      remaining:
        Number(item.qty) * factors[itemIndex].factor -
        (returned.get(itemIndex) ?? 0),
      amount: Number("unitPrice" in item ? item.unitPrice : item.unitCost),
      net: nets[itemIndex] ?? 0,
      itemQty: Number(item.qty) * factors[itemIndex].factor,
      returnedBefore: returned.get(itemIndex) ?? 0,
    }));
    // What this sale paid with store credit, and how much of the sale has been refunded already.
    const refundedBefore = (loaded.extra.returns ?? [])
      .filter((r) => r.kind === kind && r.status !== "voided")
      .reduce((sum, r) => sum + Number(r.total ?? 0), 0);
    return {
      partyId,
      candidates,
      creditUsed: Number(parent.creditUsed ?? 0),
      saleTotal: Number(parent.total ?? 0),
      refundedBefore,
    };
  }, [kind, loaded.record, loaded.extra]);

  const [picks, setPicks] = useState<Record<number, Pick>>({});
  // How the refund is settled. Nothing comes off a due unless the person says so: while they owe
  // something the screen asks (no choice made), otherwise it starts as cash.
  const [mode, setMode] = useState<SettleMode | null>(null);
  const [restock, setRestock] = useState(true);
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);

  const candidates = data?.candidates ?? [];
  const chosen = candidates.filter((c) => (picks[c.itemIndex]?.qty ?? 0) > 0);
  // What goes back for a line of a sale is what was really paid for it, in proportion to the base
  // units coming back (the server works out the same amount; this is what the screen shows and sends).
  const refundOf = (c: Candidate) =>
    kind === "sale"
      ? refundFor(
          c.net,
          c.itemQty,
          c.returnedBefore,
          baseOf(c, picks[c.itemIndex]),
        )
      : returnTotal([
          { qty: picks[c.itemIndex]?.qty ?? 0, unitCost: c.amount },
        ]);
  const total = chosen.reduce((sum, c) => sum + refundOf(c), 0);
  // How the refund is settled: what the customer (or the shop, for a supplier) still owes comes off
  // first, so cash never leaves the till for money that is also still owed.
  const party = useRecord(
    kind === "sale" ? "customers" : "suppliers",
    open ? (data?.partyId ?? null) : null,
  );
  const balance = Number(
    (party.record as { balance?: number } | undefined)?.balance ?? 0,
  );
  const hasParty = !!data?.partyId;
  const share =
    kind === "sale" && data
      ? creditShare(data.creditUsed, data.saleTotal, data.refundedBefore, total)
      : 0;
  const chosenMode: SettleMode | null =
    mode ?? (hasParty && balance > 0 ? null : "cash");
  const split = splitFor(total, balance, chosenMode ?? "cash", {
    hasParty,
    creditShare: share,
  });
  // Of what is credited: first what they owe, and the rest stays as their store credit.
  const offDue = Math.min(
    split.credited - Math.min(share, split.credited),
    Math.max(0, balance),
  );
  const keptAsCredit = split.credited - offDue;
  const needsChoice = hasParty && chosenMode === null;
  const canSave = chosen.length > 0 && !saving && !needsChoice;
  const nothingLeft = data && candidates.every((c) => c.remaining <= 0);
  const name = (c: Candidate) => c.productName;

  async function save() {
    if (!canSave) return;
    setSaving(true);
    try {
      const lines = chosen.map((c) => {
        const pick = picks[c.itemIndex];
        const factor = factorOf(c, pick);
        // A line sold in packs, or returned in another level, says its level and its base units;
        // a grocery line is sent exactly as before.
        const levelled = kind === "sale" && (c.factor !== 1 || factor !== 1);
        return {
          itemIndex: c.itemIndex,
          productId: c.productId,
          productName: c.productName,
          productNameBn: c.productNameBn,
          unit: pick.unit ?? c.unit,
          qty: pick.qty,
          ...(levelled ? { factor, qtyBase: pick.qty * factor } : {}),
          ...(kind === "sale"
            ? {
                // Per 1 of the unit it comes back in.
                unitPrice: Math.round((c.amount * factor) / c.factor),
                amount: refundOf(c),
              }
            : { unitCost: c.amount }),
        };
      });
      if (kind === "sale")
        await run("saleReturn.create", {
          id: newId(),
          saleId: refId,
          lines: lines as never,
          cashBack: split.cashBack,
          settlement: split.credited > 0 ? "credit" : "cash",
          restock,
          notes,
        });
      else
        await run("purchaseReturn.create", {
          id: newId(),
          purchaseId: refId,
          lines: lines as never,
          cashBack: split.cashBack,
          settlement: split.credited > 0 ? "credit" : "cash",
          notes,
        });
      setPicks({});
      setNotes("");
      setMode(null);
      onClose();
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("returns.title")}
    >
      {nothingLeft ? (
        <p className="py-4 text-sm text-muted-foreground">
          {t("returns.nothingLeft")}
        </p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <FieldGroup>
            <ul className="flex flex-col gap-2" data-testid="return-lines">
              {candidates
                .filter((c) => c.remaining > 0)
                .map((c) => (
                  <ReturnRow
                    key={c.itemIndex}
                    kind={kind}
                    candidate={c}
                    name={name(c)}
                    pick={picks[c.itemIndex]}
                    onPick={(pick) =>
                      setPicks((s) => ({ ...s, [c.itemIndex]: pick }))
                    }
                  />
                ))}
            </ul>

            <Field data-testid="refund-split">
              <FieldLabel>{t("returns.settlement")}</FieldLabel>
              {hasParty ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="party-balance-now"
                >
                  {balance > 0
                    ? t(
                        kind === "sale"
                          ? "returns.balanceOwes"
                          : "returns.balanceOwesSupplier",
                        { value: f.money(balance) },
                      )
                    : balance < 0
                      ? t(
                          kind === "sale"
                            ? "returns.balanceCredit"
                            : "returns.balanceCreditSupplier",
                          { value: f.money(-balance) },
                        )
                      : t("returns.balanceClear")}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t(
                    kind === "sale"
                      ? "returns.walkInCash"
                      : "returns.noSupplierCash",
                  )}
                </p>
              )}
              <ul className="flex flex-col gap-1 rounded-lg border bg-muted/30 p-2 text-sm">
                {offDue > 0 ? (
                  <li
                    className="flex justify-between gap-2"
                    data-testid="split-off"
                  >
                    <span>
                      {t(
                        kind === "sale"
                          ? "returns.splitOff"
                          : "returns.splitOffSupplier",
                      )}
                    </span>
                    <span className="font-medium">{f.money(offDue)}</span>
                  </li>
                ) : null}
                {keptAsCredit > 0 ? (
                  <li
                    className="flex justify-between gap-2"
                    data-testid="split-kept"
                  >
                    <span>
                      {t(
                        kind === "sale"
                          ? "returns.splitKept"
                          : "returns.splitKeptSupplier",
                      )}
                    </span>
                    <span className="font-medium">{f.money(keptAsCredit)}</span>
                  </li>
                ) : null}
                <li
                  className="flex justify-between gap-2"
                  data-testid="split-cash"
                >
                  <span>
                    {t(
                      kind === "sale"
                        ? "returns.splitCash"
                        : "returns.splitCashSupplier",
                    )}
                  </span>
                  <span className="font-medium">{f.money(split.cashBack)}</span>
                </li>
              </ul>
              {hasParty ? (
                <div
                  className="grid gap-1.5 sm:grid-cols-3"
                  data-testid="settle-choice"
                >
                  {(
                    [
                      [
                        "cash",
                        kind === "sale"
                          ? "returns.modeCash"
                          : "returns.modeCashSupplier",
                      ],
                      [
                        "due",
                        kind === "sale"
                          ? "returns.modeDue"
                          : "returns.modeDueSupplier",
                      ],
                      [
                        "advance",
                        kind === "sale"
                          ? "returns.modeAdvance"
                          : "returns.modeAdvanceSupplier",
                      ],
                    ] as const
                  )
                    .filter(([m]) => m !== "due" || balance > 0)
                    .map(([m, label]) => (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={chosenMode === m}
                        onClick={() => setMode(m)}
                        className={cn(
                          "rounded-lg border px-2 py-2 text-start text-sm",
                          chosenMode === m
                            ? "border-primary bg-primary/10 font-medium text-primary"
                            : "hover:bg-muted/50",
                        )}
                        data-testid={`settle-${m}`}
                      >
                        {t(label as never)}
                      </button>
                    ))}
                </div>
              ) : null}
              {needsChoice ? (
                <p
                  className="text-xs text-amber-700 dark:text-amber-400"
                  data-testid="settle-ask"
                >
                  {t(
                    kind === "sale"
                      ? "returns.chooseSettle"
                      : "returns.chooseSettleSupplier",
                  )}
                </p>
              ) : null}
            </Field>

            {kind === "sale" ? (
              <Field orientation="horizontal">
                <Checkbox
                  id="restock"
                  checked={restock}
                  onCheckedChange={(v) => setRestock(v === true)}
                />
                <FieldLabel htmlFor="restock">
                  {t("returns.restock")}
                </FieldLabel>
              </Field>
            ) : null}

            <Field>
              <FieldLabel htmlFor="return-notes">
                {t("returns.notes")}
              </FieldLabel>
              <Input
                id="return-notes"
                value={notes}
                maxLength={300}
                onChange={(e) => setNotes(e.target.value)}
              />
            </Field>

            <div className="flex items-center justify-between text-base font-semibold">
              <span>{t("returns.refundTotal")}</span>
              <span data-testid="refund-total">{f.money(total)}</span>
            </div>

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={!canSave}
                data-testid="confirm-return"
              >
                {t("returns.confirm")}
              </Button>
            </div>
          </FieldGroup>
        </form>
      )}
    </ResponsiveDialog>
  );
}

/**
 * One line that can come back. A medicine sold in packs can come back in any of its levels (a strip
 * sold, 4 tablets back): chips choose the unit, starting with the one it was sold in, and the most
 * that can come back follows the unit.
 */
function ReturnRow({
  kind,
  candidate: c,
  name,
  pick,
  onPick,
}: {
  kind: Kind;
  candidate: Candidate;
  name: string;
  pick?: Pick;
  onPick: (pick: Pick) => void;
}) {
  const t = useTranslations();
  const f = useFormat();
  const { name: unitName } = useUnits();
  const packQty = usePackQty();
  // The product's levels, for a sale line (it may have packs even when sold in its base unit).
  // Only looked up where packs can exist: a grocery return costs no extra request per line.
  const businessType = useBusinessType();
  const loaded = useRecord(
    "products",
    kind === "sale" && mayHaveLevels(businessType, c) ? c.productId : null,
  );
  const product = loaded.record as Product | undefined;
  const levels: Level[] =
    product?.packs?.length && levelsOf(product).some((l) => l.base === c.factor)
      ? levelsOf(product)
      : [];
  const factor = factorOf(c, pick);
  const unit = pick?.unit ?? c.unit;
  // The most that can come back in the chosen unit: whole ones of a pack level.
  const max =
    factor === 1 ? c.remaining : Math.floor(c.remaining / factor / 1000) * 1000;
  const remainingText =
    levels.length > 0 && product
      ? packQty(c.remaining, product)
      : `${f.qty(c.remaining / c.factor)} ${unitName(c.unit)}`;

  return (
    <li className="flex flex-col gap-2 rounded-lg border p-2">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{name}</p>
          <p className="text-xs text-muted-foreground">
            {t("returns.max", { value: remainingText })} · {f.money(c.amount)}
            {c.factor !== 1 ? ` / ${unitName(c.unit)}` : ""}
          </p>
        </div>
        <QtyField
          aria-label={t("returns.returnQty")}
          className="h-9 w-20 text-center"
          value={pick?.qty ?? 0}
          unit={unit}
          min={0}
          max={max}
          onValue={(q) => onPick({ ...pick, qty: q })}
        />
      </div>
      {levels.length > 1 ? (
        <div className="flex flex-wrap gap-1" data-testid="return-unit-chips">
          <span className="sr-only">{t("pos.unitChips")}</span>
          {levels.map((level) => {
            const on = level.base === factor;
            return (
              <button
                key={level.base}
                type="button"
                aria-pressed={on}
                // Changing the unit starts the count again (4 strips are not 4 tablets).
                onClick={() =>
                  onPick({ qty: 0, factor: level.base, unit: level.unit })
                }
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                  on
                    ? "border-primary bg-primary text-primary-foreground"
                    : "bg-card hover:bg-muted",
                )}
              >
                {unitName(level.unit)}
              </button>
            );
          })}
        </div>
      ) : null}
    </li>
  );
}
