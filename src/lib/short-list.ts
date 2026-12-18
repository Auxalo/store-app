/**
 * "ঘাটতি খাতা" (short list, plan §7.6, Phase 3): what customers asked for that the shop did not
 * have. Pure rules for the status of a row, the advance (অগ্রিম) a customer leaves on it, and which
 * rows a purchase or a sale settles. The device handler, the server and the screens use these.
 *
 * An advance is an ordinary customer deposit: `shortList.add` with `advance > 0` writes a payment
 * (`${id}:adv`, like `payment.collect`) to the customer's account, so it is their store credit. When
 * the item is sold to that customer the counter suggests using that credit (`creditUsed`) and marks
 * the row's advance used (`advanceSaleId`).
 */

import { bnToEn } from "./numerals";

export const SHORT_LIST_STATUSES = ["open", "ordered", "done"] as const;
export type ShortListStatus = (typeof SHORT_LIST_STATUSES)[number];

/** Rows one person may add in a day (the server's limit; the writes are opened to cashiers). */
export const SHORT_LIST_DAILY_LIMIT = 100;

/** The payment an advance is recorded as (customer deposit). */
export const shortListAdvanceId = (id: string) => `${id}:adv`;

const NEXT: Record<ShortListStatus, readonly ShortListStatus[]> = {
  open: ["ordered", "done"],
  // An order that fell through goes back to open.
  ordered: ["open", "done"],
  done: [],
};

/** Whether a row may move from `from` to `to`: open → ordered → done (or straight to done). */
export const canMoveShortList = (
  from: ShortListStatus,
  to: ShortListStatus,
): boolean => NEXT[from].includes(to);

/** The facts of a row these rules read. */
export interface ShortListRowFacts {
  id: string;
  status: ShortListStatus;
  productId?: string | null;
  catalogId?: string | null;
  customerId?: string | null;
  /** Poisha left as an advance (0 / absent: none). */
  advance?: number | null;
  /** The sale that used the advance; unset while it is still to be used. */
  advanceSaleId?: string | null;
}

/** Still wanted (open or ordered). */
export const isShortListOpen = (row: { status: ShortListStatus }) =>
  row.status !== "done";

/**
 * The rows a received purchase closes: still wanted, for one of the products it brought in, or (a
 * row asked for before the shop stocked it, with only a catalog item) for one of those products'
 * catalog items (`catalogIds`). Rows of free text (no product, no catalog item) are closed by hand.
 */
export function shortListRowsClosedBy<R extends ShortListRowFacts>(
  rows: readonly R[],
  productIds: Iterable<string>,
  catalogIds: Iterable<string> = [],
): R[] {
  const ids = new Set(productIds);
  const catalog = new Set(catalogIds);
  return rows.filter(
    (r) =>
      isShortListOpen(r) &&
      (r.productId
        ? ids.has(r.productId)
        : !!r.catalogId && catalog.has(r.catalogId)),
  );
}

/**
 * The catalog items, among the catalog-only rows' (no product), that one of `productIds` is: what
 * to pass as `catalogIds` above and to shortListAdvanceFor. `productsOf` gives the shop's products
 * for a catalog item (their medicine records).
 */
export function catalogIdsMatching(
  rows: readonly ShortListRowFacts[],
  productIds: Iterable<string>,
  productsOf: ReadonlyMap<string, Iterable<string>>,
): string[] {
  const products = new Set(productIds);
  return catalogOnlyIds(rows).filter((c) =>
    [...(productsOf.get(c) ?? [])].some((p) => products.has(p)),
  );
}

/** The catalog items of rows that name no product. */
export const catalogOnlyIds = (
  rows: readonly ShortListRowFacts[],
): string[] => [
  ...new Set(
    rows.flatMap((r) => (!r.productId && r.catalogId ? [r.catalogId] : [])),
  ),
];

/** A row whose advance is still to be used. */
export const hasUnusedAdvance = (row: ShortListRowFacts) =>
  (row.advance ?? 0) > 0 && !row.advanceSaleId;

/**
 * The advance to use on a sale to `customerId`: the unused advances of their rows (any status: a row
 * closed by the purchase that brought the item in still holds the advance) for a product in the cart
 * (by product, or by catalog item), capped by the customer's store credit and by the bill. Returns
 * the credit to use and the rows whose advance it uses.
 */
export function shortListAdvanceFor<R extends ShortListRowFacts>(input: {
  rows: readonly R[];
  customerId: string | null | undefined;
  productIds: Iterable<string>;
  catalogIds?: Iterable<string>;
  /** Poisha the bill comes to. */
  total: number;
  /** Poisha of store credit the customer has (−balance; 0 when they owe). */
  availableCredit: number;
}): { creditUsed: number; rows: R[] } {
  if (!input.customerId) return { creditUsed: 0, rows: [] };
  const products = new Set(input.productIds);
  const catalog = new Set(input.catalogIds ?? []);
  const rows = input.rows.filter(
    (r) =>
      r.customerId === input.customerId &&
      hasUnusedAdvance(r) &&
      ((!!r.productId && products.has(r.productId)) ||
        (!!r.catalogId && catalog.has(r.catalogId))),
  );
  const advances = rows.reduce((sum, r) => sum + (r.advance ?? 0), 0);
  const creditUsed = Math.max(
    0,
    Math.min(
      advances,
      Math.max(0, input.availableCredit),
      Math.max(0, input.total),
    ),
  );
  return { creditUsed, rows: creditUsed > 0 ? rows : [] };
}

/** A level of the linked product as the quantity reader sees it: its size and what it is called. */
export interface ShortListQtyLevel {
  /** Base units in one. */
  base: number;
  /** Its names as people type them (the unit code, the shop's name for it). */
  names: readonly string[];
}

/**
 * How much a customer asked for, in milli BASE units, read from what was typed for a row linked to
 * a shop product: the first number (Bangla or ASCII digits), in the level the text names ("২ পাতা":
 * strips), else in the product's biggest level (a box: what the order is counted in). Null when no
 * number was typed (the row keeps only its words). Today's order rounds it up to whole boxes.
 */
export function shortListQtyBase(
  text: string,
  levels: readonly ShortListQtyLevel[],
): number | null {
  const typed = bnToEn(text).toLowerCase();
  const number = typed.match(/\d+(?:\.\d+)?/);
  if (!number || levels.length === 0) return null;
  const n = Number(number[0]);
  if (!(n > 0)) return null;
  let level = levels.reduce((a, b) => (b.base > a.base ? b : a));
  let longest = 0;
  for (const l of levels)
    for (const name of l.names) {
      const key = name.trim().toLowerCase();
      if (key.length > longest && typed.includes(key)) {
        level = l;
        longest = key.length;
      }
    }
  const qtyBase = Math.round(n * level.base * 1000);
  return qtyBase >= 1 && qtyBase <= 1_000_000_000_000 ? qtyBase : null;
}
