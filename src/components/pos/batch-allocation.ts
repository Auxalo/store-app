"use client";

import { useEffect, useMemo } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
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
import { type CartLine, useCart } from "@/stores/cart";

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

/** Allocates the batched lines of a cart against products and batches as given. */
export function allocateLines(
  lines: readonly CartLine[],
  products: ReadonlyMap<string, Product>,
  batches: ReadonlyMap<string, Batch[]>,
  today: string,
  roleCanOverdraw: boolean,
): Array<{ line: CartLine; allocation: LineAllocation }> {
  const batched = batchedLines(lines);
  const productsById = new Map<string, BatchProduct>();
  for (const [id, p] of products) productsById.set(id, toBatchProduct(p));
  const results = allocateCart(batched.map(allocLineOf), {
    productsById,
    batchesByProduct: batches,
    today,
    roleCanOverdraw,
  });
  return batched.flatMap((line, i) => {
    const allocation = results[i];
    return allocation ? [{ line, allocation }] : [];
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
  const [products, batches] = await Promise.all([
    loadProductsOf(ids, mode),
    loadBatchesOf(ids, mode),
  ]);
  return {
    results: allocateLines(lines, products, batches, today, roleCanOverdraw),
    batches,
  };
}

/**
 * Keeps the cart's batched lines allocated while the cart is open: each shows its batches, its
 * notices (split, expired, needs a manager) and its price from them. Returns the batches of the
 * products in the cart (for the batch picker), or undefined while they load.
 */
export function useCartAllocation(): Map<string, Batch[]> | undefined {
  const lines = useCart((s) => s.lines);
  const saving = useCart((s) => s.saving);
  const apply = useCart((s) => s.applyAllocations);
  const { role } = useProfile();
  const ids = useMemo(
    () => [...new Set(batchedLines(lines).map((l) => l.productId))].sort(),
    [lines],
  );
  const today = useShopToday(ids.length > 0);
  const products = useProductsOf(ids);
  const batches = useBatchesOf(ids);
  const overdraw = can(role, "stock.adjust");

  useEffect(() => {
    if (saving || ids.length === 0 || !products || !batches) return;
    const results = allocateLines(lines, products, batches, today, overdraw);
    apply(results.map((r) => ({ key: r.line.key, allocation: r.allocation })));
  }, [lines, products, batches, today, overdraw, saving, ids, apply]);

  return batches;
}
