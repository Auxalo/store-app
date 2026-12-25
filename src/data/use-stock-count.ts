"use client";

import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { useEffect, useState } from "react";
import { getLocalDb } from "@/db/local/db";
import { getMeta } from "@/db/local/meta";
import { type CountBlock, countBlock } from "@/lib/stock-count";
import { useConnectivity } from "@/stores/connectivity";
import { useSyncStore } from "@/sync/store";
import { useDataMode } from "./mode-store";
import type { CountServerInfo } from "./stock-count";

const TICK_MS = 5_000;

/**
 * Whether a stock count can be started or saved on this device now (plan §9.5): null when it can,
 * else why not. Offline mode: connected, nothing waiting to be sent, and a download less than 2
 * minutes old (`syncNow` in src/sync/manager.ts brings both). Online mode reads the server directly,
 * so only the connection and leftovers of this device count. Undefined while it is being found out.
 */
export function useCountBlock(): CountBlock | null | undefined {
  const mode = useDataMode();
  const connected = useConnectivity((s) => s.online);
  const problem = useSyncStore((s) => s.problem);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const state = useLiveQuery(async () => {
    const db = getLocalDb();
    const [pendingOps, lastPullAt] = await Promise.all([
      db.outbox.where("status").anyOf("pending", "syncing", "conflict").count(),
      getMeta(db, "lastPullAt"),
    ]);
    return { pendingOps, lastPullAt: lastPullAt ?? 0 };
  }, []);
  if (!state) return undefined;
  return countBlock({
    online: connected && problem !== "network",
    pendingOps: state.pendingOps,
    lastPullAt: mode === "online" ? nowMs : state.lastPullAt,
    nowMs,
  });
}

/**
 * The shop's other devices that have sent nothing for 30 minutes ("এই ডিভাইসগুলোর বিক্রি এখনো আসেনি"),
 * what was counted within 24 hours, and the latest counts. Only the server knows, in either mode;
 * undefined while (or when) it cannot be asked, which never blocks a count.
 */
export function useCountServerInfo(
  enabled = true,
): CountServerInfo | undefined {
  const { data } = useQuery({
    queryKey: ["data", "count-info"],
    enabled,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/pharmacy/count", { signal });
      if (!response.ok) throw new Error(String(response.status));
      return (await response.json()) as CountServerInfo;
    },
  });
  return enabled ? data : undefined;
}
