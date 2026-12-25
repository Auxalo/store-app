"use client";

import { useEffect, useMemo, useState } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useDataMode } from "@/data/mode-store";
import type { Batch, Product } from "@/db/local/types";
import {
  loadBatchesOf,
  loadProductsOf,
  useBatchesOf,
  useProductsOf,
  useShopToday,
} from "@/hooks/use-batches";
import {
  type AllocLine,
  allocateCart,
  type BatchProduct,
  type LineAllocation,
} from "@/lib/batches";
import { lineClearanceBp } from "@/lib/clearance";
import { type CartLine, type LineAllocUpdate, useCart } from "@/stores/cart";

/** Per product, whether a catalog recall names a batch (see features/pharmacy/ui/counter-recalls). */
export type RecalledBatches = ReadonlyMap<
  string,
  (batch: Pick<Batch, "batchKey">) => boolean
>;
const NO_RECALLS: RecalledBatches = new Map();

/**
 * The batches recalls name for these products (a medicine's catalog item is recalled for some
 * batches): read only for batched cart lines, so a grocery cart never loads any of it.
 */
export async function loadRecalls(
  productIds: readonly string[],
  mode: "online" | "offline",
): Promise<RecalledBatches> {
  if (productIds.length === 0) return NO_RECALLS;
  const { loadRecalledBatches } = await import(
    "@/features/pharmacy/ui/counter-recalls"
  );
  return loadRecalledBatches(productIds, mode);
}

/**
 * The batches as the counter allocates from them: a batch a recall names is set aside, so first
 * expiry first skips it (as the sale command does) and the batch picker cannot pin it.
 */
export function withRecalls(
  batches: ReadonlyMap<string, Batch[]>,
  recalled: RecalledBatches,
): Map<string, Batch[]> {
  if (recalled.size === 0) return new Map(batches);
  const out = new Map<string, Batch[]>();
  for (const [productId, list] of batches) {
    const isRecalled = recalled.get(productId);
    out.set(
      productId,
      isRecalled
        ? list.map((b) =>
            b.status === "active" && isRecalled(b)
              ? { ...b, status: "quarantined" as const }
              : b,
          )
        : list,
    );
  }
  return out;
}

export { loadProductsOf, useProductsOf };

/**
 * Working out, at the counter, which batches each cart line comes from (plan §6.3): live while the
 * cart changes (so the line shows its batch and its price), and again at Complete. Only lines of
 * products that keep batches take part; a grocery cart never asks for anything here.
 */

/** What allocation reads of a product. */
export const toBatchProduct = (p: Product): BatchProduct => ({
  id: p.id,
  stock: p.stock,
  unit: p.unit,
  packs: p.packs ?? null,
  sellingPrice: p.sellingPrice,
  mrp: p.mrp ?? null,
  mrpPer: p.mrpPer ?? null,
  trackBatch: p.trackBatch ?? false,
  stockStatus: p.stockStatus ?? null,
});

/** The cart lines that are allocated (their product keeps batches). */
export const batchedLines = (lines: readonly CartLine[]) =>
  lines.filter((l) => l.trackBatch);

/** A cart line as allocation reads it. */
export const allocLineOf = (l: CartLine): AllocLine => ({
  productId: l.productId,
  qty: l.qty,
  factor: l.factor ?? 1,
  pinnedBatchId: l.pinnedBatchId ?? null,
});

/** One line's allocation, with the clearance share of the batches it comes from (0: none). */
export interface AllocatedLine {
  line: CartLine;
  allocation: LineAllocation;
  clearanceBp: number;
}

export const allocUpdateOf = (r: AllocatedLine): LineAllocUpdate => ({
  key: r.line.key,
  allocation: r.allocation,
  ...(r.clearanceBp > 0 ? { clearanceBp: r.clearanceBp } : {}),
});

/** Allocates the batched lines of a cart against products and batches as given. */
export function allocateLines(
  lines: readonly CartLine[],
  products: ReadonlyMap<string, Product>,
  batches: ReadonlyMap<string, Batch[]>,
  today: string,
  roleCanOverdraw: boolean,
  recalled: RecalledBatches = NO_RECALLS,
): AllocatedLine[] {
  const batched = batchedLines(lines);
  const productsById = new Map<string, BatchProduct>();
  for (const [id, p] of products) productsById.set(id, toBatchProduct(p));
  const results = allocateCart(batched.map(allocLineOf), {
    productsById,
    batchesByProduct: withRecalls(batches, recalled),
    today,
    roleCanOverdraw,
  });
  return batched.flatMap((line, i) => {
    const allocation = results[i];
    if (!allocation) return [];
    const own = new Map(
      (batches.get(line.productId) ?? []).map((b) => [b.id, b]),
    );
    const clearanceBp = lineClearanceBp(allocation.batches, own, today);
    return [{ line, allocation, clearanceBp }];
  });
}

/**
 * The batched lines of the cart allocated right now, from fresh reads (at Complete): the products
 * and batches as they are this moment, and today in the shop.
 */
export async function allocateNow(
  lines: readonly CartLine[],
  mode: "online" | "offline",
  today: string,
  roleCanOverdraw: boolean,
) {
  const ids = [...new Set(batchedLines(lines).map((l) => l.productId))];
  const [products, batches, recalled] = await Promise.all([
    loadProductsOf(ids, mode),
    loadBatchesOf(ids, mode),
    loadRecalls(ids, mode),
  ]);
  return {
    results: allocateLines(
      lines,
      products,
      batches,
      today,
      roleCanOverdraw,
      recalled,
    ),
    batches: withRecalls(batches, recalled),
  };
}

/**
 * Keeps the cart's batched lines allocated while the cart is open: each shows its batches, its
 * notices (split, expired, needs a manager) and its price from them. Returns the batches of the
 * products in the cart (for the batch picker; a recalled one shows as set aside), or undefined while
 * they load.
 */
export function useCartAllocation(): Map<string, Batch[]> | undefined {
  const lines = useCart((s) => s.lines);
  const saving = useCart((s) => s.saving);
  const apply = useCart((s) => s.applyAllocations);
  const { role } = useProfile();
  const mode = useDataMode() === "online" ? "online" : "offline";
  const ids = useMemo(
    () => [...new Set(batchedLines(lines).map((l) => l.productId))].sort(),
    [lines],
  );
  const idsKey = ids.join(",");
  const today = useShopToday(ids.length > 0);
  const products = useProductsOf(ids);
  const rawBatches = useBatchesOf(ids);
  const overdraw = can(role, "stock.adjust");
  const recalled = useRecalls(ids, idsKey, mode, products);
  const batches = useMemo(
    () =>
      rawBatches && recalled ? withRecalls(rawBatches, recalled) : undefined,
    [rawBatches, recalled],
  );

  useEffect(() => {
    if (saving || ids.length === 0 || !products || !batches) return;
    const results = allocateLines(lines, products, batches, today, overdraw);
    apply(results.map(allocUpdateOf));
  }, [lines, products, batches, today, overdraw, saving, ids, apply]);

  return batches;
}

/**
 * The recalls of the cart's batched products, read again when the products change (a pharmacy
 * record linked or edited comes with a product change) or a new catalog arrives on the next
 * Complete (allocateNow reads them fresh). Undefined while loading.
 */
function useRecalls(
  ids: readonly string[],
  idsKey: string,
  mode: "online" | "offline",
  products: ReadonlyMap<string, Product> | undefined,
): RecalledBatches | undefined {
  const [state, setState] = useState<{
    key: string;
    recalled: RecalledBatches;
  } | null>(null);
  // Read again when one of the products changes (by its version), never just because a list was
  // made anew: a new Map each render must not start a new read (or a render loop).
  const productsKey = products
    ? [...products.values()].map((p) => `${p.id}:${p.version}`).join(",")
    : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the ids (idsKey), mode and the products' versions
  useEffect(() => {
    // Nothing batched in the cart: nothing to read (and nothing to set).
    if (ids.length === 0) return;
    let cancelled = false;
    loadRecalls(ids, mode)
      .catch(() => NO_RECALLS)
      .then((recalled) => {
        if (!cancelled) setState({ key: idsKey, recalled });
      });
    return () => {
      cancelled = true;
    };
  }, [idsKey, mode, productsKey]);
  // Until this cart's own answer comes, the last one (if it was for the same products) holds.
  if (ids.length === 0) return NO_RECALLS;
  return state?.key === idsKey ? state.recalled : undefined;
}
