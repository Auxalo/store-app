import { type BatchRow, nearestExpiry } from "../batches";
import { formatExpiry, NO_EXPIRY } from "../expiry";
import type { Formatter } from "../format";
import { enToBn } from "../numerals";
import { mrpOf } from "../packs";

/**
 * The extra line of a pharmacy shelf label: the printed MRP and the nearest expiry on the shelf,
 * "এমআরপি ৳৪৫৫ · মেয়াদ ০৭/২৭" (LabelInput `detail`). Pure: the words come from the caller's
 * messages.
 */
export interface ShelfLabelFacts {
  /** The MRP as printed (for its own pack size), or null. */
  mrp: number | null;
  /** The nearest expiry that can still be sold ("YYYY-MM-DD"), or null. */
  expiry: string | null;
}

/** What a product's shelf label can say. Expired, set-aside and empty batches do not count. */
export function shelfLabelFacts(
  product: { id: string; mrp?: number | null; mrpPer?: number | null },
  batches: readonly BatchRow[],
  today: string,
): ShelfLabelFacts {
  const expiry = nearestExpiry(
    batches.filter((b) => b.productId === product.id),
    today,
  );
  return {
    mrp: mrpOf(product)?.mrp ?? null,
    expiry: expiry && expiry < NO_EXPIRY ? expiry : null,
  };
}

/** The line, in the format's digits; undefined when there is nothing to say. */
export function shelfLabelLine(
  facts: ShelfLabelFacts,
  words: { mrp: string; expiry: string },
  f: Pick<Formatter, "money" | "tag">,
): string | undefined {
  const parts: string[] = [];
  if (facts.mrp !== null) parts.push(`${words.mrp} ${f.money(facts.mrp)}`);
  const date = facts.expiry ? formatExpiry(facts.expiry) : "";
  if (date)
    parts.push(
      `${words.expiry} ${f.tag.endsWith("-nu-beng") ? enToBn(date) : date}`,
    );
  return parts.length ? parts.join(" · ") : undefined;
}
