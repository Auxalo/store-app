"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { getLocalDb, type StoreDB } from "@/db/local/db";
import type { Product } from "@/db/local/types";
import { DataError } from "./errors";
import { useDataModeStore } from "./mode-store";
import { fetchPage, fetchRecord } from "./online";
import { parseListParams } from "./spec";

/**
 * The shop's side of the medicine catalog, whichever way this device gets its data (the catalog
 * itself is always on the device: src/features/pharmacy/catalog). Used by the POS search (catalog
 * items the shop already stocks are listed above the divider, not below it), "link my products",
 * and the catalog download (rows the shop points at are kept when a new snapshot drops them).
 */

const PAGE = 200;
/** A pharmacy has a few thousand medicines; this bounds a runaway loop, not a real shop. */
const MAX_PAGES = 100;

/**
 * Every catalog id the shop's medicines point at, read from the device's records (offline mode).
 * A deleted product's record does not count (the server deletes it with the product; until that
 * comes back, or for an older record, its product says so): it can be found and added again.
 */
export async function localShopCatalogIds(
  db: StoreDB = getLocalDb(),
): Promise<string[]> {
  const records = (
    await db.pharmacyProducts.where("catalogId").above("").toArray()
  ).filter((r) => !r.deletedAt && typeof r.catalogId === "string");
  if (records.length === 0) return [];
  const products = await db.products.bulkGet(records.map((r) => r.productId));
  const ids = new Set<string>();
  records.forEach((r, i) => {
    const product = products[i];
    if (product && !product.deletedAt) ids.add(r.catalogId as string);
  });
  return [...ids];
}

/** The same from the server (online mode), page by page. */
export async function onlineShopCatalogIds(
  signal?: AbortSignal,
): Promise<string[]> {
  const ids = new Set<string>();
  const params = parseListParams("pharmacyProducts", {});
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchPage(
      "pharmacyProducts",
      params,
      cursor,
      PAGE,
      signal,
    );
    for (const doc of result.items)
      if (typeof doc.catalogId === "string" && !doc.deletedAt)
        ids.add(doc.catalogId);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return [...ids];
}

/** The catalog ids the shop's medicines point at, in this device's mode. */
export function shopCatalogIds(): Promise<string[]> {
  return useDataModeStore.getState().mode === "online"
    ? onlineShopCatalogIds()
    : localShopCatalogIds();
}

/** {@link shopCatalogIds} for a screen (live in offline mode; cached for a minute online). */
export function useShopCatalogIds(): ReadonlySet<string> | undefined {
  const mode = useDataModeStore((s) => s.mode);
  const local = useLiveQuery(
    async () =>
      mode === "offline" ? new Set(await localShopCatalogIds()) : undefined,
    [mode],
  );
  const online = useQuery({
    queryKey: ["data", "list", "pharmacyProducts", "catalogIds"],
    enabled: mode === "online",
    queryFn: async ({ signal }) => new Set(await onlineShopCatalogIds(signal)),
    staleTime: 60_000,
  });
  return mode === "online" ? online.data : local;
}

/** A product that can be sold: not deleted, hidden or replaced by another. */
const sellable = (p: Product | null | undefined): p is Product =>
  !!p && !p.deletedAt && p.isActive !== false && !p.replacedBy;

/** The shop's products of these catalog medicines, in the order of `ids` (offline mode). */
export async function localProductsOfCatalog(
  ids: readonly string[],
  db: StoreDB = getLocalDb(),
): Promise<Product[]> {
  if (ids.length === 0) return [];
  const records = (
    await db.pharmacyProducts
      .where("catalogId")
      .anyOf([...ids])
      .toArray()
  )
    .filter((r) => !r.deletedAt)
    .sort(
      (a, b) =>
        ids.indexOf(a.catalogId as string) - ids.indexOf(b.catalogId as string),
    );
  return (await db.products.bulkGet(records.map((r) => r.productId))).filter(
    sellable,
  );
}

/** The same from the server (online mode). For a few ids: it asks for each. */
export async function onlineProductsOfCatalog(
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<Product[]> {
  const found = await Promise.all(
    ids.map(async (catalogId) => {
      const { items } = await fetchPage(
        "pharmacyProducts",
        parseListParams("pharmacyProducts", { catalogId }),
        null,
        PAGE,
        signal,
      );
      return Promise.all(
        items
          .filter((r) => !r.deletedAt)
          .map((r) =>
            fetchRecord("products", String(r.productId), signal).catch(
              (error: unknown) => {
                // Its product is gone: not one to suggest.
                if (error instanceof DataError && error.status === 404)
                  return null;
                throw error;
              },
            ),
          ),
      );
    }),
  );
  return found
    .flat()
    .map((r) => r?.record as unknown as Product | null | undefined)
    .filter(sellable);
}
