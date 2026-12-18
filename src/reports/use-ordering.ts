"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { useDataMode } from "@/data/mode-store";
import {
  localTodaysOrder,
  onlineTodaysOrder,
  type TodaysOrder,
} from "@/data/ordering";
import { getLocalDb } from "@/db/local/db";
import type { SupplierDuesReport } from "./supplier-dues";
import { loadSupplierDues } from "./supplier-dues-local";

/**
 * The ordering reports on screen (pharmacy, Phase 3): from this device (offline mode, live) or the
 * server (online mode: `/api/pharmacy/orders` for today's order, `/api/reports/supplier-dues` for
 * the report of src/reports/supplier-dues.ts). Switched off, they ask nothing.
 */

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return (await response.json()) as T;
}

/** Today's order ("আজকের অর্ডার", see src/data/ordering.ts): live on the device, or the server's. */
export function useTodaysOrder(enabled = true): TodaysOrder | undefined {
  const mode = useDataMode();
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled ? localTodaysOrder() : undefined,
    [mode, enabled],
  );
  const online = useQuery({
    queryKey: ["data", "reorder", "today"],
    enabled: mode === "online" && enabled,
    queryFn: ({ signal }) => onlineTodaysOrder(signal),
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}

/** What the shop owes each supplier and by when ("due in 5 days", "overdue"). */
export function useSupplierDues(
  enabled = true,
): SupplierDuesReport | undefined {
  const mode = useDataMode();
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled
        ? loadSupplierDues(getLocalDb())
        : undefined,
    [mode, enabled],
  );
  const online = useQuery({
    queryKey: ["data", "supplier-dues"],
    enabled: mode === "online" && enabled,
    queryFn: ({ signal }) =>
      getJson<SupplierDuesReport>("/api/reports/supplier-dues", signal),
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}
