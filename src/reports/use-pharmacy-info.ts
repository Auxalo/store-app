"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { useMemo } from "react";
import { useDataMode } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import type { CatalogReviewRow } from "@/lib/catalog-review";
import type { TurnoverVsVat } from "@/lib/turnover-vat";
import { usePreferences } from "@/stores/preferences";
import type { CatalogReviewReport } from "./catalog-review";
import { loadCatalogReview } from "./catalog-review-local";
import { type TurnoverReport, turnoverView } from "./turnover";
import { loadTurnover } from "./turnover-local";

/**
 * The pharmacy's information reports on screen (Phase 5): from this device (offline mode, live) or
 * the server (online mode), which answers with the same shapes from the same functions:
 *   /api/reports/turnover         turnover by month (TurnoverReport; report.view)
 *   /api/reports/catalog-review   the "not in catalog" list (CatalogReviewReport; product.edit)
 * Switched off (`enabled` false), they ask nothing.
 */

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return (await response.json()) as T;
}

/** "Turnover vs VAT lines": monthly turnover next to the ৳50 lakh line. */
export function useTurnoverVsVat(enabled = true): TurnoverVsVat | undefined {
  const mode = useDataMode();
  const timeZone = usePreferences((s) => s.timeZone);
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled
        ? loadTurnover(getLocalDb(), timeZone)
        : undefined,
    [mode, enabled, timeZone],
  );
  const online = useQuery({
    queryKey: ["data", "turnover"],
    enabled: mode === "online" && enabled,
    queryFn: ({ signal }) =>
      getJson<TurnoverReport>("/api/reports/turnover", signal),
  });
  const report = enabled
    ? mode === "online"
      ? online.data
      : local
    : undefined;
  return useMemo(() => (report ? turnoverView(report) : undefined), [report]);
}

/** Medicines not in the catalog, or quick-added and not checked yet, newest first. */
export function useCatalogReview(
  enabled = true,
): CatalogReviewRow[] | undefined {
  const mode = useDataMode();
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled
        ? loadCatalogReview(getLocalDb())
        : undefined,
    [mode, enabled],
  );
  const online = useQuery({
    queryKey: ["data", "catalog-review"],
    enabled: mode === "online" && enabled,
    queryFn: ({ signal }) =>
      getJson<CatalogReviewReport>("/api/reports/catalog-review", signal),
  });
  if (!enabled) return undefined;
  return (mode === "online" ? online.data : local)?.rows;
}
