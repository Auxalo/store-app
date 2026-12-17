"use client";

import { useEffect, useState } from "react";
import { useList } from "@/data/hooks";
import { fetchPage } from "@/data/online";
import { parseListParams } from "@/data/spec";
import { getLocalDb } from "@/db/local/db";
import type {
  CatalogItemRow,
  PharmacyProduct,
  Product,
} from "@/db/local/types";
import type { CatalogCounterRule } from "@/lib/catalog";
import { getCatalogDb } from "../catalog/db";
import { catalogFactsFor, counterRuleOf } from "../catalog/facts";
import { type CatalogHit, catalogItem } from "../catalog/search";
import { useCatalogStatus } from "./catalog-ui";

/**
 * A medicine's pharmacy record and what the catalog says about it, for the screens (product view,
 * the cart line, "link my products"). Works in both data modes: the record is a list item
 * (`pharmacyProducts?productId=`), the catalog is always on the device.
 */

/** The product's pharmacy record (null: it has none; undefined: loading). */
export function usePharmacyRecord(
  productId: string | null | undefined,
): PharmacyProduct | null | undefined {
  const list = useList(
    "pharmacyProducts",
    { productId: productId ?? undefined },
    { pageSize: 1, enabled: !!productId },
  );
  if (!productId) return null;
  if (list.status === "loading") return undefined;
  const record = (list.items as unknown as PharmacyProduct[]).find(
    (r) => r.productId === productId && !r.deletedAt,
  );
  return record ?? null;
}

/** The catalog row a record points at, with its details (null: none, or not downloaded). */
export function useLinkedCatalog(
  catalogId: string | null | undefined,
): CatalogHit | null | undefined {
  const progress = useCatalogStatus();
  const [hit, setHit] = useState<CatalogHit | null | undefined>(undefined);
  const version = progress.version;
  useEffect(() => {
    if (!catalogId) {
      setHit(null);
      return;
    }
    let cancelled = false;
    void version;
    catalogItem(getCatalogDb(), catalogId)
      .then((h) => !cancelled && setHit(h))
      .catch(() => !cancelled && setHit(null));
    return () => {
      cancelled = true;
    };
  }, [catalogId, version]);
  return hit;
}

export interface CounterFacts {
  rule: CatalogCounterRule;
  item: CatalogItemRow | null;
  /** The live catalog version (an override is given for it). */
  version: number | null;
}

/** What the counter does with this medicine (banned, recalled batches, info, ok). */
export function useCounterRule(
  ph: Pick<PharmacyProduct, "catalogId" | "bannedOk"> | null | undefined,
): CounterFacts {
  const progress = useCatalogStatus();
  const [facts, setFacts] = useState<CounterFacts>({
    rule: "ok",
    item: null,
    version: null,
  });
  const catalogId = ph?.catalogId ?? null;
  const okKey = ph?.bannedOk ? `${ph.bannedOk.v}:${ph.bannedOk.reason}` : "";
  const version = progress.version;
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the record's catalog fields
  useEffect(() => {
    if (!catalogId || !ph) {
      setFacts({ rule: "ok", item: null, version });
      return;
    }
    let cancelled = false;
    catalogFactsFor(getCatalogDb(), [catalogId])
      .then((f) => {
        if (cancelled) return;
        setFacts({
          rule: counterRuleOf(ph, f),
          item: f.items.get(catalogId) ?? null,
          version: f.version,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [catalogId, okKey, version]);
  return facts;
}

const PAGE = 200;
const MAX_PAGES = 100;

/** Every product of the shop (for "link my products"), from the device or the server. */
export async function loadAllProducts(
  mode: "online" | "offline",
): Promise<Product[]> {
  if (mode === "offline") return getLocalDb().products.toArray();
  const out: Product[] = [];
  const params = parseListParams("products", { active: "all" });
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchPage("products", params, cursor, PAGE);
    out.push(...(result.items as unknown as Product[]));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return out;
}

/** Every pharmacy record of the shop, from the device or the server. */
export async function loadAllPharmacy(
  mode: "online" | "offline",
): Promise<PharmacyProduct[]> {
  if (mode === "offline") return getLocalDb().pharmacyProducts.toArray();
  const out: PharmacyProduct[] = [];
  const params = parseListParams("pharmacyProducts", {});
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchPage("pharmacyProducts", params, cursor, PAGE);
    out.push(...(result.items as unknown as PharmacyProduct[]));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return out;
}
