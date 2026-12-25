import {
  batchReturnValue,
  type CompanyReturnReason,
  type CompanyReturnState,
  companyReturnState,
  returnNeedsManager,
  type SettlementAmounts,
} from "@/lib/company-returns";
import { divRound } from "@/lib/money";
import { levelsOf } from "@/lib/packs";
import type { UnitCode } from "@/lib/units";
import {
  checkRow,
  type GridRow,
  purchaseLineOf,
  type RowCheck,
  type RowProduct,
} from "./purchase-rows";

/**
 * What the company-return screens (plan §9.3) build and send, as pure code: a line of the builder →
 * a `purchaseReturn.create` line, and a replacement row → a `purchaseReturn.settle` line. Money
 * poisha, quantities milli BASE units unless said otherwise.
 */

/** A quantity as a line says it: in whole strips when it is that (what companies take), else in units. */
export function lineLevel(
  product: Pick<RowProduct, "unit" | "packs">,
  qtyBase: number,
): { unit: UnitCode; factor: number; qty: number } {
  const strip = levelsOf(product).find((l) => l.unit === "strip");
  if (strip && qtyBase > 0 && qtyBase % (strip.base * 1000) === 0)
    return {
      unit: strip.unit,
      factor: strip.base,
      qty: qtyBase / strip.base,
    };
  return { unit: product.unit, factor: 1, qty: qtyBase };
}

/** One batch in the builder, as the person set it. */
export interface ReturnDraftLine {
  batchId: string;
  productId: string;
  productName: string;
  on: boolean;
  qtyBase: number;
  reason: CompanyReturnReason;
}

/** A batch as the builder prices and checks a line. */
export interface ReturnDraftBatch {
  qty: number;
  costTotal: number;
  costQty: number;
}

/** What a line is worth: its quantity at the batch's cost (the device and the server work out the same). */
export const draftValue = (
  line: Pick<ReturnDraftLine, "qtyBase">,
  batch: ReturnDraftBatch | undefined,
  purchasePrice: number,
): number =>
  line.qtyBase > 0
    ? batchReturnValue(
        batch ?? { costTotal: 0, costQty: 0 },
        purchasePrice,
        line.qtyBase,
      )
    : 0;

/** The lines that go: chosen, with a quantity. */
export const sentLines = (lines: readonly ReturnDraftLine[]) =>
  lines.filter((l) => l.on && l.qtyBase > 0);

/** Whether any line sends back more than its batch holds by the records (asks to confirm, row 59). */
export const overBatch = (
  lines: readonly ReturnDraftLine[],
  batches: ReadonlyMap<string, ReturnDraftBatch>,
) =>
  sentLines(lines).filter((l) =>
    returnNeedsManager(l.qtyBase, batches.get(l.batchId)?.qty ?? 0),
  );

/** The chosen lines as `purchaseReturn.create` sends them. */
export function returnLinesOf(
  lines: readonly ReturnDraftLine[],
  products: ReadonlyMap<
    string,
    Pick<RowProduct, "unit" | "packs" | "purchasePrice">
  >,
  batches: ReadonlyMap<string, ReturnDraftBatch>,
) {
  return sentLines(lines).flatMap((l, itemIndex) => {
    const product = products.get(l.productId);
    if (!product) return [];
    const amount = draftValue(
      l,
      batches.get(l.batchId),
      product.purchasePrice ?? 0,
    );
    const level = lineLevel(product, l.qtyBase);
    return [
      {
        itemIndex,
        productId: l.productId,
        productName: l.productName,
        ...level,
        qtyBase: l.qtyBase,
        unitCost: divRound(amount * 1000, level.qty),
        batchId: l.batchId,
        amount,
        reason: l.reason,
      },
    ];
  });
}

/**
 * A replacement row, checked by the purchase grid's own rules: all of it is free, so the TP is not
 * required (it only says how the claim is spread).
 */
const freeRow = (row: GridRow): GridRow => ({
  ...row,
  qty: 0,
  freeQty: row.qty,
  discountPct: "",
});

export const checkReplacement = (
  row: GridRow,
  today: string,
  batches: Parameters<typeof checkRow>[3],
): RowCheck => checkRow(freeRow(row), "purchase", today, batches);

/** A replacement row as `purchaseReturn.settle` sends it (check it first). */
export function replacementLineOf(
  storeId: string,
  row: GridRow,
  check: RowCheck,
) {
  const {
    qty: _qty,
    unitCost: _cost,
    discount: _discount,
    ...line
  } = purchaseLineOf(storeId, freeRow(row), check);
  return { ...line, tp: Math.max(0, row.unitCost ?? 0) };
}

/** Where the return would stand once this settlement is saved. */
export const afterSettlement = (
  ret: { total: number; status?: string | null },
  settlements: readonly SettlementAmounts[],
  next: SettlementAmounts,
): CompanyReturnState => companyReturnState(ret, [...settlements, next]);
