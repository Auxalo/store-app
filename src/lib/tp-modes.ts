import { divRound } from "./money";

/**
 * TP input modes (plan §7.3, Phase 3): how the TP cell of a purchase line is typed. Remembered per
 * supplier (`supplier.tpMode`, with the supplier's default `vatBp` / `commissionBp`). Every mode
 * gives the line's `unitCost` (poisha per one of the line's unit) on the device; the server only
 * ever sees `unitCost`, so nothing here is needed to read a stored purchase.
 *
 * - `tp`: the TP, typed as it is (mode a).
 * - `tpVat`: TP + VAT% (company invoices print the TP and VAT apart). ৳382.50 + 2.4% = ৳391.68.
 * - `mrpLess`: the line unit's MRP − a commission % (wholesalers). ৳455 − 12% = ৳400.40.
 */
export const TP_MODES = ["tp", "tpVat", "mrpLess"] as const;
export type TpMode = (typeof TP_MODES)[number];

export const isTpMode = (value: unknown): value is TpMode =>
  TP_MODES.includes(value as TpMode);

/** The highest VAT a supplier may default to, basis points (100%). */
export const MAX_VAT_BP = 10_000;
/** The highest commission, basis points (99%: the cost can never reach 0). */
export const MAX_COMMISSION_BP = 9_900;

/**
 * The line's `unitCost` (poisha per one of the line's unit) from what was typed in `mode`:
 * - `tp`: `value` is the TP itself;
 * - `tpVat`: `value` is the TP before VAT, `rateBp` the VAT (basis points);
 * - `mrpLess`: `value` is the MRP of one of the line's unit, `rateBp` the commission.
 * Rounded half away from zero to the poisha (divRound). Never negative.
 */
export function tpUnitCost(mode: TpMode, value: number, rateBp = 0): number {
  const v = Math.max(0, Math.round(value));
  const rate = Math.max(0, Math.round(rateBp));
  switch (mode) {
    case "tpVat":
      return divRound(v * (10_000 + Math.min(rate, MAX_VAT_BP)), 10_000);
    case "mrpLess":
      return divRound(v * (10_000 - Math.min(rate, MAX_COMMISSION_BP)), 10_000);
    default:
      return v;
  }
}

/** What a supplier remembers about its TP cell (all optional: a grocery supplier has none). */
export interface SupplierTpDefaults {
  tpMode?: TpMode | null;
  vatBp?: number | null;
  commissionBp?: number | null;
}

/** The mode a supplier's TP cell opens in (`tp` unless the supplier remembers another). */
export const tpModeOf = (supplier?: SupplierTpDefaults | null): TpMode =>
  supplier?.tpMode && isTpMode(supplier.tpMode) ? supplier.tpMode : "tp";

/** The rate (basis points) a mode starts with for this supplier: its VAT, its commission, or 0. */
export function tpModeRate(
  mode: TpMode,
  supplier?: SupplierTpDefaults | null,
): number {
  if (mode === "tpVat") return supplier?.vatBp ?? 0;
  if (mode === "mrpLess") return supplier?.commissionBp ?? 0;
  return 0;
}
