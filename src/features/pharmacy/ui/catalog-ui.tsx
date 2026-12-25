"use client";

import { CloudDownload, Loader2, Snowflake } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { CatalogItemRow } from "@/db/local/types";
import { useFormat } from "@/i18n/use-format";
import type { CatalogStatus, RxClass } from "@/lib/catalog";
import { planCatalogQuery } from "@/lib/catalog-tokens";
import { cn } from "@/lib/utils";
import { getCatalogDb } from "../catalog/db";
import { noteCatalogMiss } from "../catalog/miss-log";
import {
  type CatalogProgress,
  catalogFraction,
  catalogReady,
  useCatalogProgress,
} from "../catalog/progress";
import { type CatalogHit, searchCatalogOutcome } from "../catalog/search";
import {
  catalogSyncUnderway,
  loadCatalogProgress,
  NO_CATALOG,
  startCatalogSync,
} from "../catalog/sync";

/**
 * Pieces every catalog screen shares (POS search, "add to my shop", product form, purchase entry,
 * the catalog page): where the download is, searching it, and the badges a medicine carries.
 * Pharmacy-only: loaded through next/dynamic or from /pharmacy/** pages.
 */

/** The shop's list may show the answer to the letters before for a moment: wait it out. */
const NOTE_MISS_AFTER_MS = 500;

let progressLoaded = false;

/** The download's state; the live catalog's facts are read once per page load. */
export function useCatalogStatus(): CatalogProgress {
  const progress = useCatalogProgress();
  useEffect(() => {
    if (progressLoaded) return;
    progressLoaded = true;
    void loadCatalogProgress().catch(() => {
      progressLoaded = false;
    });
  }, []);
  return progress;
}

/**
 * Searches the catalog as the query changes (undefined: not downloaded yet, or still asking). One
 * that finds nothing is noted for the operator (../catalog/miss-log.ts), unless the shop's own list
 * beside it answers it: a soap the shop sells is no medicine to learn.
 */
export function useCatalogSearch(
  query: string,
  options: {
    exclude?: ReadonlySet<string>;
    limit?: number;
    enabled?: boolean;
    /** Whether the shop's own list found this query (null: still looking; left out: no such list). */
    shopFound?: boolean | null;
  } = {},
): { ready: boolean; hits: CatalogHit[] | undefined } {
  const progress = useCatalogStatus();
  const ready = catalogReady(progress);
  const { exclude, limit = 12, enabled = true, shopFound = false } = options;
  const [hits, setHits] = useState<CatalogHit[] | undefined>();
  const [missed, setMissed] = useState<string | null>(null);
  const q = query.trim();
  const version = progress.version;
  useEffect(() => {
    if (!ready || !enabled) {
      setHits(undefined);
      return;
    }
    if (!planCatalogQuery(q)) {
      setHits([]);
      return;
    }
    let cancelled = false;
    // `version`: a new snapshot swapped in answers again.
    void version;
    searchCatalogOutcome(getCatalogDb(), q, { exclude, limit })
      .then((found) => {
        if (cancelled) return;
        setHits(found.hits);
        setMissed(found.missed ? q : null);
      })
      .catch(() => !cancelled && setHits([]));
    return () => {
      cancelled = true;
    };
  }, [q, ready, enabled, exclude, limit, version]);

  // Noted once, when the shop's list has answered too (either may be first).
  const miss = missed === q && shopFound === false ? q : null;
  const noted = useRef<string | null>(null);
  useEffect(() => {
    if (missed !== q) noted.current = null;
    if (miss === null || noted.current === miss) return;
    const timer = setTimeout(() => {
      noted.current = miss;
      // (A log that cannot be written never fails a search.)
      void noteCatalogMiss(getCatalogDb(), miss).catch(() => undefined);
    }, NOTE_MISS_AFTER_MS);
    return () => clearTimeout(timer);
  }, [miss, missed, q]);
  return { ready, hits };
}

/**
 * "ওষুধের তালিকা নামানো হচ্ছে…" while the first download runs (search then covers the shop's own
 * products only). A spinner only while something is really on its way; otherwise what stopped it
 * (Data Saver, no space, a failed attempt, nothing asked yet) with "Download now".
 */
export function CatalogBanner({ className }: { className?: string }) {
  const t = useTranslations("pharmacy.catalog");
  const f = useFormat();
  const progress = useCatalogStatus();
  if (catalogReady(progress)) return null;
  // No catalog on the server yet: search covers the shop's own products, and there is nothing to wait for.
  if (progress.status === "error" && progress.error === NO_CATALOG) return null;
  const view = bannerView(progress.status, catalogSyncUnderway());
  const fraction = catalogFraction(progress);
  const text =
    view === "working"
      ? `${t("downloading")}${fraction > 0 ? ` ${f.integer(Math.round(fraction * 100))}%` : ""}`
      : view === "paused"
        ? t("paused")
        : view === "noSpace"
          ? t("statusText.noSpace")
          : view === "error"
            ? t("statusText.error")
            : t("notDownloaded");
  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-lg border border-dashed bg-muted/40 px-3 py-2 text-xs text-muted-foreground",
        className,
      )}
      role="status"
      data-testid="catalog-banner"
      data-state={view}
    >
      {view === "working" ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
      ) : (
        <CloudDownload className="size-3.5 shrink-0" aria-hidden />
      )}
      <span className="min-w-0 flex-1">{text}</span>
      {view !== "working" ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7"
          onClick={() => void startCatalogSync({ force: true })}
          data-testid="catalog-download-now"
        >
          {t("downloadNow")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * What the banner shows for a download state: the spinner only for checking, downloading and
 * swapping (or a run about to start); "idle" with nothing underway (the catalog was removed from
 * this phone, say) asks to download.
 */
export function bannerView(
  status: CatalogProgress["status"],
  underway: boolean,
): "working" | "paused" | "noSpace" | "error" | "idle" {
  switch (status) {
    case "checking":
    case "downloading":
    case "swapping":
      return "working";
    case "paused":
      return "paused";
    case "noSpace":
      return "noSpace";
    case "error":
      return "error";
    default:
      return underway ? "working" : "idle";
  }
}

/** The class of a medicine, when it is more than "sold freely". */
export function RxBadge({
  rx,
  className,
}: {
  rx: RxClass | null | undefined;
  className?: string;
}) {
  const t = useTranslations("pharmacy.catalog.rx");
  if (!rx || rx === "otc" || rx === "unknown") return null;
  return (
    <Badge
      variant={
        rx === "narcotic" || rx === "psychotropic" ? "destructive" : "outline"
      }
      className={cn("h-5 px-1.5 text-[10px]", className)}
      data-testid="rx-badge"
    >
      {t(rx)}
    </Badge>
  );
}

/** Banned / recalled / suspended / retired in the registry (nothing when active). */
export function CatalogStatusBadge({
  status,
  className,
}: {
  status: CatalogStatus | null | undefined;
  className?: string;
}) {
  const t = useTranslations("pharmacy.catalog.status");
  if (!status || status === "active") return null;
  return (
    <Badge
      variant={
        status === "banned" || status === "recalled"
          ? "destructive"
          : "secondary"
      }
      className={cn("h-5 px-1.5 text-[10px]", className)}
      data-testid="catalog-status-badge"
      data-status={status}
    >
      {t(status)}
    </Badge>
  );
}

/** The grey "তালিকায় নেই" tag of a custom medicine. */
export function CustomBadge({ className }: { className?: string }) {
  const t = useTranslations("pharmacy.catalog");
  return (
    <Badge
      variant="secondary"
      className={cn("h-5 px-1.5 text-[10px] text-muted-foreground", className)}
      data-testid="custom-badge"
    >
      {t("custom")}
    </Badge>
  );
}

/** A catalog result: name, generic, company and its badges. */
export function CatalogHitText({ hit }: { hit: CatalogHit }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate font-medium">{hit.name}</span>
        <CatalogStatusBadge status={hit.item.status} />
        <RxBadge rx={hit.item.rx} />
        {hit.item.coldChain ? (
          <Snowflake
            className="size-3.5 shrink-0 text-sky-600"
            aria-hidden
            data-testid="cold-chain"
          />
        ) : null}
      </span>
      <span className="block truncate text-xs text-muted-foreground">
        {catalogSubline(hit.item, hit.company?.short || hit.company?.name)}
      </span>
    </span>
  );
}

/**
 * Above results found only by how the words sound ("seklo" → Seclo): they are guesses at a
 * medicine, so say so. Nothing for results that match what was typed.
 */
export function SimilarNote({ hits }: { hits: readonly CatalogHit[] }) {
  const t = useTranslations("pharmacy.catalog");
  if (hits[0]?.stage !== "phonetic") return null;
  return (
    <p
      className="text-xs text-amber-700 dark:text-amber-400"
      role="note"
      data-testid="catalog-similar"
    >
      {t("similar")}
    </p>
  );
}

/** "paracetamol · Beximco" */
export const catalogSubline = (
  item: Pick<CatalogItemRow, "genericText">,
  company?: string,
) => [item.genericText, company].filter(Boolean).join(" · ");
