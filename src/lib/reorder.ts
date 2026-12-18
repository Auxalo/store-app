import { type AlternativeFacts, alternativeKey } from "./alternatives";
import { enToBn } from "./numerals";
import type { ShortListRowFacts } from "./short-list";

/**
 * The reorder list and "আজকের অর্ডার" (today's order, plan §7.6, Phase 3). Pure: the screen gathers
 * the shop's products (with their pharmacy record, generic / strength / form / company read from the
 * catalog or the shop's own text), the short list and the suppliers; this decides what to order,
 * how many boxes, and under which company, and writes the WhatsApp text.
 */

// ---------------------------------------------------------------------------------------------
// Reorder

export interface ReorderCandidate extends AlternativeFacts {
  productId: string;
  name: string;
  /** Milli base units that may be sold now (sellable batches + pool). */
  sellable: number;
  /** Milli base units: the product's low-stock threshold (0: never reordered by itself). */
  lowStockThreshold: number;
  /** The manufacturer (catalog company id), when known. */
  companyId?: string | null;
  companyName?: string | null;
  /** Base units in one box (the product's biggest pack level; 1 when it has none). */
  boxBase?: number | null;
  /** Inactive, replaced or deleted products are never reordered (and cover nothing). */
  hidden?: boolean;
}

export interface ReorderLine {
  productId: string;
  name: string;
  companyId: string | null;
  companyName: string;
  /** Milli base units to bring the product back up to twice its threshold. */
  qtyBase: number;
  /** Boxes to order: qtyBase in boxes, rounded up, at least 1. */
  boxes: number;
  /** Generic + strength + form (or the product itself when the generic is not known). */
  groupKey: string;
  /** Other low brands of the same group also on the list (the shop may order just one of them). */
  alternatives: number;
}

const isLow = (c: ReorderCandidate) =>
  c.lowStockThreshold > 0 && c.sellable <= c.lowStockThreshold;
/** In stock above its threshold (or, without a threshold, in stock at all). */
const covers = (c: ReorderCandidate) =>
  c.lowStockThreshold > 0 ? c.sellable > c.lowStockThreshold : c.sellable > 0;

/** Whole boxes for `qtyBase` milli base units, rounded up (at least 1). */
export function boxesFor(qtyBase: number, boxBase?: number | null): number {
  const perBox = Math.max(1, Math.round(boxBase ?? 1)) * 1000;
  return Math.max(1, Math.ceil(Math.max(0, qtyBase) / perBox));
}

/**
 * What to reorder: products at or under their low-stock threshold, grouped by generic + strength +
 * form, so a group with any brand still in stock (above its threshold) is not flagged at all. The
 * quantity brings each product to twice its threshold, in whole boxes. Sorted by company, then
 * name.
 */
export function reorderList(
  candidates: readonly ReorderCandidate[],
): ReorderLine[] {
  const groups = new Map<string, ReorderCandidate[]>();
  for (const c of candidates) {
    if (c.hidden) continue;
    const key = alternativeKey(c) ?? `p:${c.productId}`;
    const members = groups.get(key) ?? [];
    members.push(c);
    groups.set(key, members);
  }
  const out: ReorderLine[] = [];
  for (const [groupKey, members] of groups) {
    if (members.some(covers)) continue;
    const low = members.filter(isLow);
    for (const c of low) {
      const qtyBase = Math.max(
        0,
        2 * c.lowStockThreshold - Math.max(0, c.sellable),
      );
      out.push({
        productId: c.productId,
        name: c.name,
        companyId: c.companyId ?? null,
        companyName: (c.companyName ?? "").trim(),
        qtyBase,
        boxes: boxesFor(qtyBase, c.boxBase),
        groupKey,
        alternatives: low.length - 1,
      });
    }
  }
  return out.sort(
    (a, b) => compareCompany(a, b) || a.name.localeCompare(b.name, "en"),
  );
}

/** By company name, the lines without a company last. */
function compareCompany(
  a: { companyId: string | null; companyName: string },
  b: { companyId: string | null; companyName: string },
): number {
  const aNone = !a.companyId && !a.companyName;
  const bNone = !b.companyId && !b.companyName;
  if (aNone !== bNone) return aNone ? 1 : -1;
  return a.companyName.localeCompare(b.companyName, "en");
}

// ---------------------------------------------------------------------------------------------
// Today's order

/** A short-list row as the order reads it (with its product's company and box, when known). */
export interface OrderShortListRow extends ShortListRowFacts {
  name: string;
  qtyText?: string;
  /** Milli base units wanted, when the counter knew the product and the quantity. */
  qtyBase?: number | null;
  companyId?: string | null;
  companyName?: string | null;
  boxBase?: number | null;
  customerPhone?: string;
}

export interface OrderSupplier {
  id: string;
  name: string;
  /** Catalog company ids this supplier brings (supplier.companyIds). */
  companyIds?: readonly string[] | null;
}

export interface OrderLine {
  /** productId, or `s:${rowId}` for a short-list row of free text. */
  key: string;
  productId: string | null;
  name: string;
  /** Whole boxes; null when only the short list's text says how many ("2 পাতা"). */
  boxes: number | null;
  /** The short list's own words, when it gave no box count. */
  qtyText: string;
  /** On the reorder list (low stock). */
  reorder: boolean;
  /** The short-list rows this line orders (to mark them "ordered"). */
  shortListIds: string[];
}

export interface OrderGroup {
  companyId: string | null;
  /** "" when the company is not known (shown as "অন্যান্য"). */
  companyName: string;
  /** Suppliers who bring this company (supplier.companyIds), by name. */
  suppliers: OrderSupplier[];
  lines: OrderLine[];
}

/**
 * Today's order: the open short-list rows and the reorder list, one line per product (a product on
 * both adds the boxes), grouped by company with the suppliers who bring it. Rows already "ordered"
 * or "done" are not ordered again.
 */
export function buildTodaysOrder(input: {
  reorder: readonly ReorderLine[];
  shortList: readonly OrderShortListRow[];
  suppliers?: readonly OrderSupplier[];
}): OrderGroup[] {
  const groups = new Map<string, OrderGroup>();
  const lines = new Map<string, OrderLine>();
  const suppliersOf = (companyId: string | null) =>
    companyId
      ? (input.suppliers ?? [])
          .filter((s) => s.companyIds?.includes(companyId))
          .sort((a, b) => a.name.localeCompare(b.name, "en"))
      : [];
  const groupOf = (companyId: string | null, companyName: string) => {
    const key = companyId ? `c:${companyId}` : `n:${companyName}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        companyId,
        companyName,
        suppliers: suppliersOf(companyId),
        lines: [],
      };
      groups.set(key, g);
    }
    return g;
  };

  for (const r of input.reorder) {
    const line: OrderLine = {
      key: r.productId,
      productId: r.productId,
      name: r.name,
      boxes: r.boxes,
      qtyText: "",
      reorder: true,
      shortListIds: [],
    };
    lines.set(line.key, line);
    groupOf(r.companyId, r.companyName).lines.push(line);
  }

  for (const row of input.shortList) {
    if (row.status !== "open") continue;
    const boxes =
      row.productId && (row.qtyBase ?? 0) > 0
        ? boxesFor(row.qtyBase ?? 0, row.boxBase)
        : null;
    const qtyText = (row.qtyText ?? "").trim();
    const key = row.productId ?? `s:${row.id}`;
    const existing = lines.get(key);
    if (existing) {
      existing.shortListIds.push(row.id);
      if (boxes !== null) existing.boxes = (existing.boxes ?? 0) + boxes;
      else if (qtyText)
        existing.qtyText = existing.qtyText
          ? `${existing.qtyText}, ${qtyText}`
          : qtyText;
      continue;
    }
    const line: OrderLine = {
      key,
      productId: row.productId ?? null,
      name: row.name,
      boxes,
      qtyText: boxes === null ? qtyText : "",
      reorder: false,
      shortListIds: [row.id],
    };
    lines.set(key, line);
    groupOf(row.companyId ?? null, (row.companyName ?? "").trim()).lines.push(
      line,
    );
  }

  const out = [...groups.values()];
  for (const g of out)
    g.lines.sort((a, b) => a.name.localeCompare(b.name, "en"));
  return out.sort(compareCompany);
}

/** "YYYY-MM-DD" → "DD/MM/YYYY" in Bangla digits. */
const bnDate = (ymd: string) => {
  const [y, m, d] = ymd.split("-");
  return enToBn(d && m && y ? `${d}/${m}/${y}` : ymd);
};

/**
 * Today's order as WhatsApp text, in Bangla: a title with the date (and the shop), then each company
 * in bold with its lines numbered ("১. Seclo 20 — ৩ বক্স"), lines without a box count with the
 * short list's words, and the number of items at the end.
 */
export function todaysOrderText(
  groups: readonly OrderGroup[],
  opts: { date: string; shopName?: string },
): string {
  const out: string[] = [`*আজকের অর্ডার* — ${bnDate(opts.date)}`];
  const shop = (opts.shopName ?? "").trim();
  if (shop) out.push(shop);
  let count = 0;
  for (const g of groups) {
    if (g.lines.length === 0) continue;
    out.push("", `*${g.companyName || "অন্যান্য"}*`);
    g.lines.forEach((l, i) => {
      count += 1;
      const qty =
        l.boxes !== null
          ? `${enToBn(String(l.boxes))} বক্স`
          : l.qtyText || "পরিমাণ জানাবেন";
      out.push(`${enToBn(String(i + 1))}. ${l.name} — ${qty}`);
    });
  }
  out.push("", `মোট ${enToBn(String(count))}টি আইটেম`);
  return out.join("\n");
}
