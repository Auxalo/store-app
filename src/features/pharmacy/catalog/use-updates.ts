"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { useDataMode } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import type { CatalogUpdate } from "@/lib/catalog-updates";
import { getCatalogDb } from "./db";
import {
  localCatalogUpdates,
  type MedicineUpdate,
  withCatalogNames,
} from "./updates";

/**
 * The shop's catalog update badges ("আপডেট আছে"), by product id: from this device's records and
 * catalog (offline mode, live), or the server's (online mode, named from this device's catalog).
 * Switched off, it asks nothing.
 */
export function useCatalogUpdates(
  enabled = true,
): Map<string, MedicineUpdate> | undefined {
  const mode = useDataMode();
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled
        ? localCatalogUpdates(getLocalDb(), getCatalogDb())
        : undefined,
    [mode, enabled],
  );
  const online = useQuery({
    queryKey: ["data", "catalog-updates"],
    enabled: mode === "online" && enabled,
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/reports/catalog-updates", {
        signal,
      });
      if (!response.ok) throw new Error(String(response.status));
      const { updates } = (await response.json()) as {
        updates: Array<{
          productId: string;
          catalogId: string;
          update: CatalogUpdate;
        }>;
      };
      return withCatalogNames(getCatalogDb(), updates);
    },
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}
