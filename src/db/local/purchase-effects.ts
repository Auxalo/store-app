import { derivedSellingPrice } from "@/lib/packs";
import {
  type LandedOptions,
  landedCosts,
  landedLineFlags,
  linePurchasePrice,
  purchaseLineBase,
} from "@/lib/purchase-math";

/** A purchase line as the device handler and the overlay both read it (missing fields: grocery). */
export interface PurchaseLineEffect {
  productId: string;
  qty: number;
  unitCost: number;
  discount?: number;
  factor?: number | null;
  freeQty?: number | null;
  batchId?: string | null;
  mrp?: number;
  mrpPer?: number;
  /** A cross-product bonus: the index of the paid line it came free with. */
  bonusForLine?: number | null;
}

export interface ProductPriceChanges {
  purchasePrice?: number;
  mrp?: number;
  mrpPer?: number;
  sellingPrice?: number;
}

/**
 * What a purchase (with "update costs" on) sets on each product, from its last line of the product:
 * the purchase price (a line stored with its landed cost, see landedLineFlags: that cost over paid
 * + free base units; a line of only free goods that took no share of any cost changes nothing),
 * and the printed MRP the invoice gives (the selling price follows it). The device handler and the overlay both use this, so they always agree.
 * `extraCost` and `options` are the purchase's (absent on older ones: 0, off), so the landed cost
 * is the one its lines were stored with.
 */
export function purchasePriceChanges(
  lines: readonly PurchaseLineEffect[],
  billDiscount: number,
  extraCost = 0,
  options: LandedOptions = {},
): Map<string, ProductPriceChanges> {
  const landed = landedCosts(lines, billDiscount, extraCost, options);
  const landedLine = landedLineFlags(lines, extraCost, options);
  const out = new Map<string, ProductPriceChanges>();
  lines.forEach((line, index) => {
    const changes = { ...out.get(line.productId) };
    const purchasePrice = linePurchasePrice(
      line,
      landed[index],
      landedLine[index],
    );
    if (purchasePrice !== null) changes.purchasePrice = purchasePrice;
    if (line.mrp) {
      const mrpPer = line.mrpPer ?? 1;
      changes.mrp = line.mrp;
      changes.mrpPer = mrpPer;
      const selling = derivedSellingPrice({ mrp: line.mrp, mrpPer });
      if (selling !== null) changes.sellingPrice = selling;
    }
    out.set(line.productId, changes);
  });
  return out;
}

/** Milli base units a purchase brings in, per product (paid and free). */
export function purchaseStockIn(
  lines: readonly PurchaseLineEffect[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines)
    out.set(
      line.productId,
      (out.get(line.productId) ?? 0) + purchaseLineBase(line),
    );
  return out;
}
