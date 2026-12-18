import { divRound } from "@/lib/money";
import { isBonusLine } from "@/lib/purchase-math";
import { type TpMode, tpUnitCost } from "@/lib/tp-modes";
import type { GridRow } from "../core/purchase-rows";

/**
 * Phase 3 additions to a purchase grid row (plan §7.1, §7.3, §7.4), kept beside the core row so the
 * core stays what Phase 1 tested: how its TP is typed (mode a / b / c), the paid line a free line
 * came with (cross-product bonus), and whether a new batch no. was confirmed. Pure.
 */
export interface GridRowUi extends GridRow {
  /** How the TP cell is typed (src/lib/tp-modes.ts). */
  tpMode: TpMode;
  /** Mode "tpVat": the TP before VAT, per one of the row's level (poisha), or null. */
  tpTyped: number | null;
  /** A free-only row: the key of the paid row it came free with (cross-product bonus), or null. */
  bonusFor: string | null;
  /** The batch no. is new for this product on purpose (the "did you mean" was answered "no"). */
  batchNoOk: boolean;
}

/** The rates the TP modes use on this purchase (from the supplier; editable on the grid). */
export interface TpRates {
  vatBp: number;
  commissionBp: number;
}

/** The MRP of one of the row's level (its box, strip...), from the row's MRP; null without one. */
export function lineMrpOf(
  row: Pick<GridRow, "mrp" | "mrpPer" | "factor">,
): number | null {
  if (row.mrp === null || !(row.mrp > 0)) return null;
  return divRound(row.mrp * row.factor, Math.max(1, row.mrpPer));
}

/**
 * The row's TP per one of its level, as the mode says: typed (a), TP + VAT (b), or the level's MRP
 * less the commission (c). Null when the mode has nothing to work from yet.
 */
export function rowUnitCost(row: GridRowUi, rates: TpRates): number | null {
  switch (row.tpMode) {
    case "tpVat":
      return row.tpTyped === null
        ? null
        : tpUnitCost("tpVat", row.tpTyped, rates.vatBp);
    case "mrpLess": {
      const mrp = lineMrpOf(row);
      return mrp === null
        ? null
        : tpUnitCost("mrpLess", mrp, rates.commissionBp);
    }
    default:
      return row.unitCost;
  }
}

/** The row as the core reads it: `unitCost` worked out from its mode. */
export const effectiveRow = (row: GridRowUi, rates: TpRates): GridRowUi =>
  row.tpMode === "tp" ? row : { ...row, unitCost: rowUnitCost(row, rates) };

/** The next mode of the chip on the TP cell: a → b → c → a. */
export function nextTpMode(mode: TpMode): TpMode {
  return mode === "tp" ? "tpVat" : mode === "tpVat" ? "mrpLess" : "tp";
}

/**
 * A row switched to `mode`: to (a) it keeps the TP it came to; to (b) the TP before VAT is typed
 * afresh (the old figure may already include VAT); (c) works from the row's MRP.
 */
export function switchTpMode(
  row: GridRowUi,
  mode: TpMode,
  rates: TpRates,
): Partial<GridRowUi> {
  if (mode === row.tpMode) return {};
  if (mode === "tp") return { tpMode: mode, unitCost: rowUnitCost(row, rates) };
  if (mode === "tpVat") return { tpMode: mode, tpTyped: null };
  return { tpMode: mode };
}

/**
 * A patch that changes the row's level (`factor`): a TP before VAT typed for the old level follows
 * it, like the TP itself does.
 */
export function followFactor(
  row: GridRowUi,
  patch: Partial<GridRowUi>,
): Partial<GridRowUi> {
  if (
    patch.factor === undefined ||
    patch.factor === row.factor ||
    row.tpTyped === null ||
    "tpTyped" in patch
  )
    return patch;
  return {
    ...patch,
    tpTyped: Math.round((row.tpTyped / Math.max(1, row.factor)) * patch.factor),
  };
}

/** Whether a row can be a cross-product bonus (free only, on a purchase). */
export const isFreeOnly = (row: Pick<GridRow, "qty" | "freeQty">) =>
  row.qty === 0 && row.freeQty > 0;

/**
 * Each row's `bonusForLine` (the index of its paid row in the purchase) when that is a valid bonus
 * (src/lib/purchase-math.ts isBonusLine): free-only, naming another row that is paid for and is not
 * a bonus itself. Anything else is null, so a row changed after linking never blocks saving.
 */
export function bonusIndexes(
  rows: ReadonlyArray<Pick<GridRowUi, "key" | "qty" | "freeQty" | "bonusFor">>,
): Array<number | null> {
  const at = new Map(rows.map((r, i) => [r.key, i]));
  const raw = rows.map((r) => {
    if (!r.bonusFor || !isFreeOnly(r)) return null;
    return at.get(r.bonusFor) ?? null;
  });
  const lines = rows.map((r, i) => ({
    qty: r.qty,
    unitCost: 0,
    discount: 0,
    bonusForLine: raw[i],
  }));
  return raw.map((target, i) =>
    target !== null && isBonusLine(lines, i) ? target : null,
  );
}
