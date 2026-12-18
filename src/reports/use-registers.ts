"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useDataMode } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import { RX_PATIENT_PERMISSION } from "@/lib/rx";
import { usePreferences } from "@/stores/preferences";
import type {
  ProfitParams,
  ProfitReport,
  RegisterParams,
  RegisterReport,
} from "./registers";
import { loadProfit, loadRegister } from "./registers-local";

/**
 * The pharmacy registers and the profit report on screen: from this device (offline mode, live) or
 * the server (online mode: `/api/reports/registers` and `/api/reports/profit`, which take the same
 * query). Switched off (`enabled` false, or no params), they ask nothing.
 */

const query = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) search.set(k, v);
  return search.toString();
};

export function useRegister(
  params: RegisterParams | null,
  options: { enabled?: boolean; companyName?: (id: string) => string } = {},
): RegisterReport | undefined {
  const mode = useDataMode();
  const { role } = useProfile();
  const timeZone = usePreferences((s) => s.timeZone);
  const enabled = (options.enabled ?? true) && params !== null;
  const canSeePatients = can(role, RX_PATIENT_PERMISSION);
  const { companyName } = options;
  const local = useLiveQuery(
    async () =>
      mode === "offline" && enabled && params
        ? loadRegister(getLocalDb(), params, timeZone, {
            canSeePatients,
            companyName,
          })
        : undefined,
    [
      mode,
      enabled,
      params?.kind,
      params?.from,
      params?.to,
      params?.productId,
      timeZone,
      canSeePatients,
      companyName,
    ],
  );
  const online = useQuery({
    queryKey: ["data", "registers", params],
    enabled: mode === "online" && enabled,
    queryFn: async ({ signal }) => {
      const response = await fetch(
        `/api/reports/registers?${query({ ...params })}`,
        { signal },
      );
      if (!response.ok) throw new Error(String(response.status));
      return (await response.json()) as RegisterReport;
    },
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}

export function useProfitReport(
  params: ProfitParams | null,
  enabled = true,
): ProfitReport | undefined {
  const mode = useDataMode();
  const timeZone = usePreferences((s) => s.timeZone);
  const on = enabled && params !== null;
  const local = useLiveQuery(
    async () =>
      mode === "offline" && on && params
        ? loadProfit(getLocalDb(), params, timeZone)
        : undefined,
    [mode, on, params?.by, params?.from, params?.to, timeZone],
  );
  const online = useQuery({
    queryKey: ["data", "profit", params],
    enabled: mode === "online" && on,
    queryFn: async ({ signal }) => {
      const response = await fetch(
        `/api/reports/profit?${query({ ...params })}`,
        { signal },
      );
      if (!response.ok) throw new Error(String(response.status));
      return (await response.json()) as ProfitReport;
    },
  });
  if (!on) return undefined;
  return mode === "online" ? online.data : local;
}
