"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useBillingStore } from "@/billing/client";
import { useDataMode } from "@/data/mode-store";
import { fetchPage, fetchRecord } from "@/data/online";
import { type ListParams, parseListParams } from "@/data/spec";
import { getLocalDb } from "@/db/local/db";
import { batchesByProducts } from "@/db/local/queries/batches";
import type { Batch, Product } from "@/db/local/types";
import { useFormat } from "@/i18n/use-format";
import { addDays, clockProblem, formatExpiry, todayYmd } from "@/lib/expiry";
import type { BatchReports } from "@/reports/batches";
import { loadBatchReports, loadSaleExceptions } from "@/reports/batches-local";
import { usePreferences } from "@/stores/preferences";

/**
 * Batches on screen (pharmacy). Every hook here asks for nothing when it is given no product ids
 * or is switched off, so a grocery screen that mounts one costs no query at all.
 */

const offsetOf = (offset: number) => (Number.isFinite(offset) ? offset : 0);

/**
 * The current time, looked at once a minute, that changes (and so re-renders the screen) only when
 * `seen` of it changes: "today" turning over at midnight on an open screen, not every minute. Off,
 * it does not tick at all (a grocery counter never re-renders for it).
 */
function useMinute(seen: (nowMs: number) => string, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const look = () => {
      const next = Date.now();
      setNow((prev) => (seen(prev) === seen(next) ? prev : next));
    };
    look();
    const id = setInterval(look, 60_000);
    return () => clearInterval(id);
  }, [seen, enabled]);
  return now;
}

/**
 * Today in the shop ("YYYY-MM-DD"): the shop's time zone (never the phone's) and the server's
 * clock as last measured (the phone's clock corrected by the offset seen at the last answer).
 * `enabled` false: worked out once, never ticking (a screen that has no batches to look at).
 */
export function useShopToday(enabled = true): string {
  const timeZone = usePreferences((s) => s.timeZone);
  const offset = offsetOf(useBillingStore((s) => s.offsetMs));
  const seen = useCallback(
    (nowMs: number) => todayYmd(timeZone, nowMs + offset),
    [timeZone, offset],
  );
  return seen(useMinute(seen, enabled));
}

/** Today in the shop, worked out right now (for a decision taken outside a render). */
export function shopTodayNow(): string {
  const timeZone = usePreferences.getState().timeZone;
  const offset = useBillingStore.getState().offsetMs;
  return todayYmd(timeZone, Date.now() + offsetOf(offset));
}

/** Why the phone's clock cannot be trusted for expiry right now, or null (see clockProblem). */
export function clockProblemNow(): "behind" | "skew" | null {
  const { offsetMs, highWater } = useBillingStore.getState();
  return clockProblem({
    nowMs: Date.now(),
    lastServerTimeMs: highWater,
    clockOffsetMs: offsetMs,
  });
}

/** The same, kept up to date on screen (the POS banner "ফোনের তারিখ/সময় ঠিক করুন"). */
export function useClockProblem(enabled = true): "behind" | "skew" | null {
  const offsetMs = useBillingStore((s) => s.offsetMs);
  const highWater = useBillingStore((s) => s.highWater);
  const problemAt = useCallback(
    (nowMs: number) =>
      clockProblem({
        nowMs,
        lastServerTimeMs: highWater,
        clockOffsetMs: offsetMs,
      }),
    [offsetMs, highWater],
  );
  const seen = useCallback(
    (nowMs: number) => String(problemAt(nowMs)),
    [problemAt],
  );
  const now = useMinute(seen, enabled);
  return enabled ? problemAt(now) : null;
}

/**
 * An expiry as printed on the strip ("০৭/২৭" in Bangla, "07/27" in English), or "no expiry" for
 * a batch that has none printed.
 */
export function useExpiryText(): (ymd: string | null | undefined) => string {
  const f = useFormat();
  const t = useTranslations("pharmacy");
  return useCallback(
    (ymd) => {
      const text = ymd ? formatExpiry(ymd) : "";
      return text
        ? text.replace(/\d/g, (d) => f.integer(Number(d)))
        : t("noExpiry");
    },
    [f, t],
  );
}

/** How many batches one product may have that a screen asks for at once. */
const PER_PRODUCT = 200;

const batchListParams = (productId: string) =>
  parseListParams("batches", {
    productId,
    status: "all",
  }) as ListParams<"batches">;

/** Several products' batches (merged ones included), from the server, one request per product. */
export async function fetchBatchesOf(
  productIds: readonly string[],
): Promise<Map<string, Batch[]>> {
  const out = new Map<string, Batch[]>();
  const pages = await Promise.all(
    productIds.map((id) =>
      fetchPage("batches", batchListParams(id), null, PER_PRODUCT),
    ),
  );
  productIds.forEach((id, i) => {
    out.set(id, pages[i].items as unknown as Batch[]);
  });
  return out;
}

/** Several products' batches, from wherever this device reads (merged ones included). */
export async function loadBatchesOf(
  productIds: readonly string[],
  mode: "online" | "offline",
): Promise<Map<string, Batch[]>> {
  if (productIds.length === 0) return new Map();
  return mode === "online"
    ? fetchBatchesOf(productIds)
    : batchesByProducts(getLocalDb(), productIds);
}

const EMPTY = new Map<string, Batch[]>();

/**
 * The batches of these products, live: from the device (offline mode) or the server (online mode,
 * one request per product, cached). Undefined while loading; an empty map for no products.
 */
export function useBatchesOf(
  productIds: readonly string[],
): Map<string, Batch[]> | undefined {
  const mode = useDataMode();
  const key = [...new Set(productIds)].sort();
  const keyText = key.join(",");
  const local = useLiveQuery(
    async () =>
      mode === "offline" && key.length > 0
        ? batchesByProducts(getLocalDb(), key)
        : undefined,
    [mode, keyText],
  );
  const online = useQueries({
    queries: (mode === "online" ? key : []).map((productId) => ({
      queryKey: ["data", "list", "batches", "of", productId],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchPage(
          "batches",
          batchListParams(productId),
          null,
          PER_PRODUCT,
          signal,
        ),
      staleTime: 15_000,
    })),
  });
  const onlineReady = online.every((q) => q.data);
  const stamp = online.map((q) => q.dataUpdatedAt).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the ids and when each answer came
  const onlineMap = useMemo(() => {
    if (mode !== "online" || !onlineReady) return undefined;
    const map = new Map<string, Batch[]>();
    key.forEach((id, i) => {
      map.set(id, (online[i]?.data?.items ?? []) as unknown as Batch[]);
    });
    return map;
  }, [mode, onlineReady, keyText, stamp]);
  if (key.length === 0) return EMPTY;
  return mode === "online" ? onlineMap : local;
}

/** One product's batches (see useBatchesOf); an empty list for a product without any. */
export function useProductBatches(
  productId: string | null | undefined,
  enabled = true,
): Batch[] | undefined {
  const map = useBatchesOf(enabled && productId ? [productId] : []);
  if (!enabled || !productId) return [];
  return map ? (map.get(productId) ?? []) : undefined;
}

/** The pharmacy's stock reports (see src/reports/batches.ts), with the server's flagged sales online. */
export type PharmacyReports = BatchReports & {
  exceptions?: Array<{
    saleId: string;
    invoiceNo: string;
    createdAt: string;
    flags: string[];
  }>;
};

/** The pharmacy's stock reports: from this device (offline mode) or the server (online mode). */
export function useBatchReports(enabled = true): PharmacyReports | undefined {
  const mode = useDataMode();
  const today = useShopToday();
  const timeZone = usePreferences((st) => st.timeZone);
  const local = useLiveQuery(async (): Promise<PharmacyReports | undefined> => {
    if (mode !== "offline" || !enabled) return undefined;
    const db = getLocalDb();
    // Flagged sales of the last 90 days (the server keeps them all; the device what it has).
    const [reports, exceptions] = await Promise.all([
      loadBatchReports(db, today),
      loadSaleExceptions(
        db,
        { from: addDays(today, -90), to: today },
        timeZone,
      ),
    ]);
    return { ...reports, exceptions };
  }, [mode, enabled, today, timeZone]);
  const online = useQuery({
    queryKey: ["data", "batchReports", today],
    enabled: mode === "online" && enabled,
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/reports/batches", { signal });
      if (!response.ok) throw new Error(String(response.status));
      return (await response.json()) as PharmacyReports;
    },
  });
  if (!enabled) return undefined;
  return mode === "online" ? online.data : local;
}

/** These products as they are now, from the device or the server. */
export async function loadProductsOf(
  productIds: readonly string[],
  mode: "online" | "offline",
): Promise<Map<string, Product>> {
  const out = new Map<string, Product>();
  if (productIds.length === 0) return out;
  if (mode === "online") {
    const records = await Promise.all(
      productIds.map((id) => fetchRecord("products", id)),
    );
    for (const r of records) {
      const p = r.record as unknown as Product;
      out.set(p.id, p);
    }
    return out;
  }
  const rows = await getLocalDb().products.bulkGet([...productIds]);
  for (const p of rows) if (p) out.set(p.id, p);
  return out;
}

/** These products, live (see loadProductsOf). */
export function useProductsOf(
  productIds: readonly string[],
): Map<string, Product> | undefined {
  const mode = useDataMode();
  const key = [...new Set(productIds)].sort();
  const keyText = key.join(",");
  const local = useLiveQuery(
    async () =>
      mode === "offline" && key.length > 0
        ? loadProductsOf(key, "offline")
        : undefined,
    [mode, keyText],
  );
  const online = useQueries({
    queries: (mode === "online" ? key : []).map((id) => ({
      queryKey: ["data", "record", "products", id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchRecord("products", id, signal),
    })),
  });
  const ready = online.every((q) => q.data);
  const stamp = online.map((q) => q.dataUpdatedAt).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the ids and when each answer came
  const onlineMap = useMemo(() => {
    if (mode !== "online" || !ready) return undefined;
    const map = new Map<string, Product>();
    for (const q of online)
      if (q.data) {
        const p = q.data.record as unknown as Product;
        map.set(p.id, p);
      }
    return map;
  }, [mode, ready, keyText, stamp]);
  if (key.length === 0) return new Map();
  return mode === "online" ? onlineMap : local;
}

/**
 * The batches of these products on this device (offline mode only; undefined otherwise or while
 * loading). For a list that only adds batch details when they are at hand (the POS search).
 */
export function useDeviceBatchesOf(
  productIds: readonly string[],
): Map<string, Batch[]> | undefined {
  const mode = useDataMode();
  const keyText = [...new Set(productIds)].sort().join(",");
  return useLiveQuery(
    async () =>
      mode === "offline" && keyText
        ? batchesByProducts(getLocalDb(), keyText.split(","))
        : undefined,
    [mode, keyText],
  );
}
