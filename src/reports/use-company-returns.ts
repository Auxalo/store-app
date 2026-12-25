"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { useDataMode } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import type { MoneyStuck } from "@/lib/company-returns";
import { usePreferences } from "@/stores/preferences";
import type { CompanyReturnBuilder } from "./company-returns";
import {
  loadCompanyReturnBuilder,
  loadMoneyStuck,
} from "./company-returns-local";
import type { DayRange } from "./compute";
import type { InspectionReport, LossReport } from "./losses";
import { loadInspection, loadLosses } from "./losses-local";

/**
 * Company returns and losses on screen (pharmacy, Phase 4): from this device (offline mode, live) or
 * the server (online mode). The server answers with the same shapes, from the same functions:
 *   /api/pharmacy/company-returns   the builder (CompanyReturnBuilder; purchase.manage)
 *   /api/reports/money-stuck        "আটকে থাকা টাকা" (MoneyStuck; purchase.manage)
 *   /api/reports/losses?from=&to=   expired / damaged register (LossReport; report.view)
 *   /api/reports/inspection         the inspection list (InspectionReport; report.view)
 * Switched off (`enabled` false), they ask nothing.
 */

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return (await response.json()) as T;
}

/** What may go back to the companies today, by manufacturer and supplier. */
export function useCompanyReturnBuilder(
  enabled = true,
): CompanyReturnBuilder | undefined {
  const mode = useDataMode();
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled
        ? loadCompanyReturnBuilder(getLocalDb())
        : undefined,
    [mode, enabled],
  );
  const online = useQuery({
    queryKey: ["data", "company-returns", "builder"],
    enabled: mode === "online" && enabled,
    queryFn: ({ signal }) =>
      getJson<CompanyReturnBuilder>("/api/pharmacy/company-returns", signal),
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}

/** "আটকে থাকা টাকা": money stuck in company returns, by company and by age. */
export function useMoneyStuck(enabled = true): MoneyStuck | undefined {
  const mode = useDataMode();
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled ? loadMoneyStuck(getLocalDb()) : undefined,
    [mode, enabled],
  );
  const online = useQuery({
    queryKey: ["data", "company-returns", "money-stuck"],
    enabled: mode === "online" && enabled,
    queryFn: ({ signal }) =>
      getJson<MoneyStuck>("/api/reports/money-stuck", signal),
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}

/** The expired / damaged register for the days of `range`. */
export function useLosses(
  range: DayRange | null,
  enabled = true,
): LossReport | undefined {
  const mode = useDataMode();
  const timeZone = usePreferences((s) => s.timeZone);
  const on = enabled && range !== null;
  const local = useLiveQuery(
    async () =>
      mode === "offline" && on && range
        ? loadLosses(getLocalDb(), range, timeZone)
        : undefined,
    [mode, on, range?.from, range?.to, timeZone],
  );
  const online = useQuery({
    queryKey: ["data", "losses", range?.from, range?.to],
    enabled: mode === "online" && on,
    queryFn: ({ signal }) =>
      getJson<LossReport>(
        `/api/reports/losses?from=${range?.from}&to=${range?.to}`,
        signal,
      ),
  });
  if (!on) return undefined;
  return mode === "online" ? online.data : local;
}

/** The inspection list: what is expired or set aside today. */
export function useInspection(enabled = true): InspectionReport | undefined {
  const mode = useDataMode();
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled ? loadInspection(getLocalDb()) : undefined,
    [mode, enabled],
  );
  const online = useQuery({
    queryKey: ["data", "losses", "inspection"],
    enabled: mode === "online" && enabled,
    queryFn: ({ signal }) =>
      getJson<InspectionReport>("/api/reports/inspection", signal),
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}
