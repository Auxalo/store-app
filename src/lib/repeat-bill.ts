import { levelsOf, type PackLevel } from "./packs";
import type { UnitCode } from "./units";

/**
 * "আগের মতো দিন" (repeat the last bill, plan §8.7): a new cart from a sale's lines, at the products'
 * CURRENT prices and with a fresh first-expiry-first allocation. This only says what to add; the
 * cart adds each product as usual (`addProduct(product, qty, { factor })`), which prices it now
 * and allocates it. Nothing of the old sale's price, discount or batches is carried over.
 */

/** A line of the old sale. */
export interface RepeatSourceLine {
  productId: string;
  productName: string;
  unit: UnitCode;
  /** Milli-units of `unit`. */
  qty: number;
  /** Base units in one of `unit` (absent: 1). */
  factor?: number | null;
}

/** A product as it is now. */
export interface RepeatProduct {
  id: string;
  unit: UnitCode;
  packs?: PackLevel[] | null;
  isActive?: boolean;
  deletedAt?: string | null;
  replacedBy?: string | null;
}

/** What to add: the product, how many and in which level. */
export interface RepeatLine {
  productId: string;
  /** Milli-units of the level. */
  qty: number;
  /** The level (base units in one); 1: the product's own unit. */
  factor: number;
  /** The old line's index. */
  itemIndex: number;
}

export type RepeatSkipReason =
  /** Deleted, or no longer on this device. */
  | "gone"
  /** Hidden by the shop. */
  | "inactive"
  /** Its base unit changed (`product.rebase`): the new product must be added by hand. */
  | "replaced";

export interface RepeatSkip {
  itemIndex: number;
  productId: string;
  productName: string;
  reason: RepeatSkipReason;
}

export interface RepeatBill {
  lines: RepeatLine[];
  skipped: RepeatSkip[];
}

/**
 * The lines to add again, in the old order. A line keeps its level when the product still has it;
 * otherwise it is added in the base unit (2 strips of 10 become 20 tablets). Lines of the same
 * product and level are added as they were (the cart merges them).
 */
export function repeatBill(
  lines: readonly RepeatSourceLine[],
  productsById: ReadonlyMap<string, RepeatProduct>,
): RepeatBill {
  const out: RepeatBill = { lines: [], skipped: [] };
  lines.forEach((line, itemIndex) => {
    const product = productsById.get(line.productId);
    const reason: RepeatSkipReason | null =
      !product || product.deletedAt
        ? "gone"
        : product.replacedBy
          ? "replaced"
          : product.isActive === false
            ? "inactive"
            : null;
    if (reason !== null || !product) {
      out.skipped.push({
        itemIndex,
        productId: line.productId,
        productName: line.productName,
        reason: reason ?? "gone",
      });
      return;
    }
    if (!(line.qty > 0)) return;
    const factor = Math.max(1, line.factor ?? 1);
    const hasLevel =
      factor === 1 || levelsOf(product).some((l) => l.base === factor);
    out.lines.push(
      hasLevel
        ? { productId: product.id, qty: line.qty, factor, itemIndex }
        : {
            productId: product.id,
            qty: line.qty * factor,
            factor: 1,
            itemIndex,
          },
    );
  });
  return out;
}
