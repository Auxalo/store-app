"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { useDataMode } from "@/data/mode-store";
import {
  localProductsOfCatalog,
  onlineProductsOfCatalog,
  useShopCatalogIds,
} from "@/data/pharmacy";
import type { Product } from "@/db/local/types";
import { getCatalogDb } from "./db";
import { shopGuesses } from "./search";

/**
 * The shop's own products a misspelt or Bangla search probably means (see shopGuesses), for a
 * "did you mean" list where the shop's list found nothing. Empty when the words match something as
 * typed; undefined while it is being worked out or when switched off.
 */
export function useShopGuesses(
  query: string,
  options: { enabled?: boolean; limit?: number } = {},
): Product[] | undefined {
  const { enabled = true, limit = 5 } = options;
  const mode = useDataMode();
  const shopIds = useShopCatalogIds();
  const q = query.trim();
  const guess = useLiveQuery(
    async () =>
      enabled && shopIds
        ? { q, ids: await shopGuesses(getCatalogDb(), q, shopIds, limit) }
        : undefined,
    [enabled, q, shopIds, limit],
  );
  // (An answer to the letters typed before is not an answer to these.)
  const ids = guess?.q === q ? guess.ids : undefined;
  const key = ids?.join(",");
  const local = useLiveQuery(
    async () =>
      mode === "offline" && ids
        ? { key, products: await localProductsOfCatalog(ids) }
        : undefined,
    [mode, key],
  );
  const online = useQuery({
    queryKey: ["data", "list", "products", "guesses", key],
    enabled: mode === "online" && !!ids?.length,
    queryFn: ({ signal }) => onlineProductsOfCatalog(ids ?? [], signal),
  });
  if (!enabled || !ids) return undefined;
  if (ids.length === 0) return [];
  if (mode === "online") return online.data;
  return local?.key === key ? local?.products : undefined;
}
