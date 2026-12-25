import { createHash } from "node:crypto";
import type { Document } from "mongodb";
import { directionOf, type ListParams, type Resource } from "@/data/spec";
import { normalizeSearch } from "@/lib/search";
import { queryTokens } from "@/lib/search-fields";
import { rangeBounds } from "@/reports/compute";

/**
 * The server's half of the list rules in `src/data/spec.ts`: the same filters and the same order,
 * written as MongoDB queries. A test runs identical questions through this and through the plain
 * reference, and requires identical answers, so the online and offline modes can never differ.
 */

export interface SortKey {
  field: string;
  dir: 1 | -1;
}

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every typed word must start some word of the record. The first word uses the index. */
function wordsClause(query: string): Document | null {
  // The most selective word first: a number (an invoice number, a phone) narrows far more than a
  // common word, and the database starts from the first one. Order never changes the answer.
  const hasDigit = (t: string) => /d/.test(t);
  const tokens = queryTokens(query).sort(
    (a, b) => Number(hasDigit(b)) - Number(hasDigit(a)) || b.length - a.length,
  );
  if (tokens.length === 0) return null;
  // One condition per word. (Written with $elemMatch: the same answer as $all, but on a big shop
  // MongoDB picks its plan far better, about 400 ms against 3 ms for "customer 2024" in 200,000 sales.)
  return {
    $and: tokens.map((token) => ({
      searchWords: {
        $elemMatch: { $regex: new RegExp(`^${escapeRegex(token)}`) },
      },
    })),
  };
}

/** The Bangla digits, by value: a rack typed "A১" is the rack "A1". */
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
/** Zero-width (non-)joiners, written as the characters: MongoDB's regexes take no `\u` escapes. */
const ZWNJ = String.fromCharCode(0x200c);
const ZWJ = String.fromCharCode(0x200d);

/**
 * Text equal to `text` the way `normalizeSearch` compares it (src/data/spec.ts): case aside,
 * Bangla or ASCII digits, any run of spaces, no zero-width joiners, nothing around it.
 */
export function looseEquals(text: string): RegExp {
  const norm = normalizeSearch(text);
  const parts = [...norm].map((ch) => {
    if (ch === " ") return "\\s+";
    const digit = "0123456789".indexOf(ch);
    if (digit >= 0) return `[${ch}${BN_DIGITS[digit]}]`;
    return escapeRegex(ch);
  });
  return new RegExp(`^\\s*${parts.join(`[${ZWNJ}${ZWJ}]*`)}\\s*$`, "i");
}

/** The UTC range of a run of store days: `from` is its first moment, `to` is where the next day begins. */
function createdAtRange(
  from: string | undefined,
  to: string | undefined,
  timeZone: string,
): Document | null {
  if (!from && !to) return null;
  const range: Document = {};
  if (from) range.$gte = rangeBounds({ from, to: from }, timeZone).start;
  if (to) range.$lt = rangeBounds({ from: to, to }, timeZone).end;
  return { createdAt: range };
}

function dateRange(
  from: string | undefined,
  to: string | undefined,
): Document | null {
  if (!from && !to) return null;
  const range: Document = {};
  if (from) range.$gte = from;
  if (to) range.$lte = to;
  return { date: range };
}

/** The Mongo filter for one list. Deleted records never show. */
export function buildFilter(
  resource: Resource,
  params: ListParams<Resource>,
  context: {
    storeId: string;
    timeZone: string;
    /** The biggest low-stock threshold in the shop: nothing above it can be "low" (lets an index narrow the search). */
    lowStockBound?: number;
  },
): Document {
  const p = params as Record<string, unknown>;
  const base: Document = { storeId: context.storeId, deletedAt: null };
  const clauses: Array<Document | null> = [];

  switch (resource) {
    case "products": {
      clauses.push(wordsClause(String(p.q ?? "")));
      if (p.active === "active") clauses.push({ isActive: { $ne: false } });
      if (p.active === "inactive") clauses.push({ isActive: false });
      if (p.unit) clauses.push({ unit: p.unit });
      if (p.categoryId === "none") clauses.push({ categoryId: null });
      else if (p.categoryId) clauses.push({ categoryId: p.categoryId });
      if (p.stock === "out") clauses.push({ stock: { $lte: 0 } });
      if (p.stock === "low") {
        if (context.lowStockBound !== undefined)
          clauses.push({ stock: { $lte: context.lowStockBound } });
        clauses.push({
          $or: [
            { stock: { $lte: 0 } },
            {
              lowStockThreshold: { $gt: 0 },
              $expr: { $lte: ["$stock", "$lowStockThreshold"] },
            },
          ],
        });
      }
      const others = clauses.filter((c): c is Document => c !== null);
      const q = String(p.q ?? "").trim();
      // An exact barcode or SKU always finds its product, whatever the other filters say.
      if (q)
        return {
          ...base,
          $or: [
            { barcode: q },
            { sku: q },
            others.length ? { $and: others } : {},
          ],
        };
      return others.length ? { ...base, $and: others } : base;
    }
    case "customers":
    case "suppliers":
      clauses.push(wordsClause(String(p.q ?? "")));
      if (p.balance === "owes") clauses.push({ balance: { $gt: 0 } });
      if (p.balance === "advance") clauses.push({ balance: { $lt: 0 } });
      break;
    case "sales":
      clauses.push(wordsClause(String(p.q ?? "")));
      clauses.push(
        createdAtRange(p.from as string, p.to as string, context.timeZone),
      );
      if (p.status !== "all") clauses.push({ status: p.status });
      if (p.method) clauses.push({ paymentMethod: p.method });
      if (p.dueOnly) clauses.push({ due: { $gt: 0 } });
      if (p.customerId) clauses.push({ customerId: p.customerId });
      break;
    case "purchases":
      clauses.push(wordsClause(String(p.q ?? "")));
      clauses.push(dateRange(p.from as string, p.to as string));
      if (p.supplierId) clauses.push({ supplierId: p.supplierId });
      if (p.dueOnly) clauses.push({ due: { $gt: 0 } });
      // Supplier dues by due date (Phase 3): still owed and due on or before this day (overdue
      // and due soon). Purchases without a due date never match.
      if (typeof p.dueBy === "string" && p.dueBy)
        clauses.push({ due: { $gt: 0 }, dueDate: { $lte: p.dueBy } });
      break;
    case "expenses":
      clauses.push(dateRange(p.from as string, p.to as string));
      if (p.category) clauses.push({ category: p.category });
      if (p.method) clauses.push({ method: p.method });
      if (p.status !== "all") clauses.push({ status: p.status });
      break;
    case "payments":
      if (p.type !== "all") clauses.push({ partyType: p.type });
      clauses.push(
        createdAtRange(p.from as string, p.to as string, context.timeZone),
      );
      if (p.partyId) clauses.push({ partyId: p.partyId });
      break;
    case "returns":
      // "all" is every sale and purchase return: a company return's settlements share the
      // collection (plan §9.3) and come only when asked for by name.
      clauses.push({ kind: p.kind === "all" ? { $ne: "settlement" } : p.kind });
      if (p.laterOnly) clauses.push({ settlement: "later" });
      if (p.refId) clauses.push({ refId: p.refId });
      if (p.creditOnly)
        clauses.push({
          $or: [
            { credited: { $gt: 0 } },
            { credited: { $exists: false }, settlement: "credit" },
          ],
        });
      clauses.push(
        createdAtRange(p.from as string, p.to as string, context.timeZone),
      );
      break;
    case "stockMovements":
      if (p.productId) clauses.push({ productId: p.productId });
      if (p.type) clauses.push({ type: p.type });
      clauses.push(
        createdAtRange(p.from as string, p.to as string, context.timeZone),
      );
      break;
    case "batches": {
      if (p.productId) clauses.push({ productId: p.productId });
      if (p.status === "current") clauses.push({ status: { $ne: "merged" } });
      else if (p.status !== "all") clauses.push({ status: p.status });
      if (p.stock === "in") clauses.push({ qty: { $ne: 0 } });
      if (p.expiryFrom || p.expiryTo) {
        const range: Document = {};
        if (p.expiryFrom) range.$gte = p.expiryFrom;
        if (p.expiryTo) range.$lte = p.expiryTo;
        clauses.push({ expiry: range });
      }
      break;
    }
    case "pharmacyProducts": {
      // A medicine's pharmacy record (pharmacy shops): by product, by catalog item ("none": the
      // custom medicines, "তালিকায় নেই"), company, generic, rack, and the "to check" list.
      if (p.productId) clauses.push({ productId: p.productId });
      if (p.catalogId === "none") clauses.push({ catalogId: null });
      else if (p.catalogId) clauses.push({ catalogId: p.catalogId });
      if (p.companyId) clauses.push({ companyId: p.companyId });
      if (p.genericId) clauses.push({ genericIds: p.genericId });
      if (p.shelf) clauses.push({ shelf: looseEquals(String(p.shelf)) });
      if (p.review) clauses.push({ review: true });
      break;
    }
    case "shortList": {
      // The short list (pharmacy, "ঘাটতি খাতা"): "wanted" (open or ordered, the default) or one
      // status, one customer's or one product's rows, and the advances still to be used.
      if (p.status === "wanted") clauses.push({ status: { $ne: "done" } });
      else if (p.status !== "all") clauses.push({ status: p.status });
      if (p.customerId) clauses.push({ customerId: p.customerId });
      if (p.productId) clauses.push({ productId: p.productId });
      if (p.advanceOnly)
        clauses.push({
          advance: { $gt: 0 },
          advanceSaleId: { $in: [null, ""] },
        });
      break;
    }
    case "rxRecords": {
      // Prescriptions (pharmacy): one sale's, by class, by whether the sale still stands, by day.
      if (p.saleId) clauses.push({ saleId: p.saleId });
      if (p.kind) clauses.push({ kinds: p.kind });
      if (p.status === "voided") clauses.push({ voided: true });
      else if (p.status === "active") clauses.push({ voided: { $ne: true } });
      clauses.push(
        createdAtRange(p.from as string, p.to as string, context.timeZone),
      );
      break;
    }
  }
  const real = clauses.filter((c): c is Document => c !== null);
  return real.length ? { ...base, $and: real } : base;
}

const SORT_FIELD: Record<string, string> = {
  name: "nameKey",
  stock: "stock",
  price: "sellingPrice",
  balance: "balance",
  total: "total",
  due: "due",
  amount: "amount",
  expiry: "expiry",
};

/** The order of one list as Mongo sort keys. The id breaks ties, in the direction of the sort. */
export function sortKeys(
  resource: Resource,
  params: ListParams<Resource>,
): SortKey[] {
  const { sort, dir } = params as { sort: string; dir?: "asc" | "desc" };
  const d: 1 | -1 = directionOf(sort, dir) === "asc" ? 1 : -1;
  const fields = SORT_FIELD[sort]
    ? [SORT_FIELD[sort]]
    : resource === "expenses" || resource === "purchases"
      ? ["date", "createdAt"]
      : ["createdAt"];
  return [
    ...fields.map((field): SortKey => ({ field, dir: d })),
    { field: "_id", dir: d },
  ];
}

/** A page boundary: the values of the last record shown, for every sort key. */
interface CursorPayload {
  /** Which question this belongs to; a cursor for a different search or filter is refused. */
  h: string;
  v: unknown[];
}

export const filterHash = (resource: Resource, params: unknown) =>
  createHash("sha1")
    .update(JSON.stringify({ resource, params }))
    .digest("hex")
    .slice(0, 12);

export function encodeCursor(hash: string, values: unknown[]): string {
  return Buffer.from(
    JSON.stringify({ h: hash, v: values } satisfies CursorPayload),
  ).toString("base64url");
}

export function decodeCursor(cursor: string, hash: string): unknown[] | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as CursorPayload;
    return parsed.h === hash && Array.isArray(parsed.v) ? parsed.v : null;
  } catch {
    return null;
  }
}

/** "After this record, in this order": a page that never repeats or skips a record. */
export function keysetFilter(keys: SortKey[], values: unknown[]): Document {
  return {
    $or: keys.map((key, i) => ({
      ...Object.fromEntries(
        keys.slice(0, i).map((k, j) => [k.field, values[j]]),
      ),
      [key.field]: { [key.dir === 1 ? "$gt" : "$lt"]: values[i] },
    })),
  };
}
