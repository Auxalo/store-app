import { avgCost } from "./batches";

/**
 * Two counter cases around customer returns (plan §8.7, §9.1; Phase 4), pure so the counter, online
 * `prepare` and the server agree:
 *   - an exchange: a return and a new sale made together, the sale linked by `exchangeOf` (the
 *     return's id). Each keeps its own money maths; the counter shows the net once.
 *   - an invoice-less return (bought elsewhere, §12 row 49): refused by default; a manager may make
 *     one at the current batch cost. Never restocked, and audited.
 */

export interface ExchangeNet {
  /** What the new sale comes to less what the return gives back (+: customer pays, −: shop pays). */
  net: number;
  customerPays: number;
  shopPays: number;
}

/**
 * The difference an exchange settles at the counter: the new sale's total less the refund. The
 * return and the sale are saved as they always are (refund and payment each in full); this is only
 * the figure the counter shows once.
 */
export function exchangeNet(refund: number, saleTotal: number): ExchangeNet {
  const net = Math.max(0, saleTotal) - Math.max(0, refund);
  return {
    net,
    customerPays: Math.max(0, net),
    shopPays: Math.max(0, -net),
  };
}

/**
 * What an exchange's two halves are paid with so that only the net changes hands: the refund goes
 * toward the new sale (`tendered` on the sale = what the customer hands over + the refund), and the
 * return is settled in cash. When the shop owes (refund > sale), the change is the shop's net.
 */
export function exchangeTender(
  refund: number,
  saleTotal: number,
  handedOver: number,
): { tendered: number; change: number } {
  const r = Math.max(0, refund);
  const tendered = Math.max(0, handedOver) + r;
  return { tendered, change: Math.max(0, tendered - Math.max(0, saleTotal)) };
}

/** Who may make an invoice-less return (owner and manager). */
export const NO_INVOICE_RETURN_PERMISSION = "sale.void" as const;

/**
 * The refund for one of the line's unit (`factor` base units) of an invoice-less return: the
 * current cost of the batch it is said to be from (its average), or the product's purchase price
 * without a batch. Rounded to the poisha.
 */
export function noInvoiceUnitPrice(
  batch: { costTotal: number; costQty: number } | null | undefined,
  purchasePrice: number,
  factor = 1,
): number {
  const perBase = batch
    ? avgCost(batch, purchasePrice)
    : Math.max(0, purchasePrice);
  return Math.max(0, Math.round(perBase * Math.max(1, factor)));
}
