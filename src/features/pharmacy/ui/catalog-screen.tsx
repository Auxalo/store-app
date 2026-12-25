"use client";

import {
  AlertTriangle,
  BookOpenCheck,
  ChevronRight,
  CloudDownload,
  Loader2,
  RefreshCw,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { BackLink } from "@/components/shared/back-link";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useFormat } from "@/i18n/use-format";
import { useCatalogReview } from "@/reports/use-pharmacy-info";
import {
  type CatalogState,
  deleteCatalogDb,
  getCatalogDb,
  readCatalogState,
} from "../catalog/db";
import {
  catalogFraction,
  catalogReady,
  useCatalogProgress,
} from "../catalog/progress";
import { NO_CATALOG, startCatalogSync } from "../catalog/sync";
import { CatalogMisses } from "./catalog-misses";
import { useCatalogStatus } from "./catalog-ui";
import { LinkProducts } from "./link-products";

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-end font-medium">{value}</dd>
    </div>
  );
}

/**
 * Customize → ওষুধের তালিকা (plan §15.1): the medicine catalog on this device — whether it is
 * downloaded, its version, size and when it was last updated, "update now" (and "download now"
 * when Data Saver paused it) — and "link my products". Source: DGDA / DGHS.
 */
export function CatalogScreen() {
  const t = useTranslations("pharmacy.catalog");
  const f = useFormat();
  const { role } = useProfile();
  const progress = useCatalogStatus();
  const editor = can(role, "product.edit");
  const toCheck = useCatalogReview(editor)?.length;
  const [state, setState] = useState<CatalogState | null>(null);
  const [removing, setRemoving] = useState(false);
  const ready = catalogReady(progress);
  const busy =
    progress.status === "checking" ||
    progress.status === "downloading" ||
    progress.status === "swapping";

  useEffect(() => {
    let cancelled = false;
    void progress.version;
    readCatalogState(getCatalogDb())
      .then((s) => !cancelled && setState(s ?? null))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [progress.version]);

  const mb = (bytes: number) =>
    `${f.number(Math.round((bytes / 1024 / 1024) * 10) / 10)} MB`;
  const statusText =
    progress.status === "error" && progress.error === NO_CATALOG
      ? t("noCatalogServer")
      : progress.status === "downloading"
        ? t("statusDownloading", {
            pct: f.integer(Math.round(catalogFraction(progress) * 100)),
          })
        : t(`statusText.${progress.status}` as never);

  async function update() {
    const result = await startCatalogSync({ force: true });
    if (result.status === "updated") toast.success(t("updated"));
    else if (result.status === "upToDate") toast.success(t("upToDate"));
  }

  async function remove() {
    try {
      await deleteCatalogDb();
      useCatalogProgress.getState().reset();
      setState(null);
      toast.success(t("removed"));
    } catch {
      toast.error(t("removeFailed"));
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <BackLink href="/customize" label={t("back")} />
      <div>
        <h2 className="flex items-center gap-2 text-xl font-semibold">
          <BookOpenCheck className="size-5 text-primary" aria-hidden />
          {t("title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>

      <section
        className="flex flex-col gap-3 rounded-xl border bg-card p-4"
        data-testid="catalog-status"
        data-status={progress.status}
      >
        <p className="flex items-center gap-2 text-sm font-medium">
          {busy ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : progress.status === "error" || progress.status === "noSpace" ? (
            <AlertTriangle className="size-4 text-destructive" aria-hidden />
          ) : (
            <CloudDownload className="size-4 text-primary" aria-hidden />
          )}
          {ready || busy || progress.status !== "idle"
            ? statusText
            : t("notYet")}
        </p>
        {progress.status === "error" &&
        progress.error &&
        progress.error !== NO_CATALOG ? (
          <p className="text-xs text-muted-foreground">
            {t("errorCode", { code: progress.error })}
          </p>
        ) : null}
        <dl className="divide-y">
          <Row
            label={t("version")}
            value={
              progress.version !== null
                ? f.integer(progress.version)
                : t("none")
            }
          />
          <Row
            label={t("itemCount")}
            value={f.integer(state?.items ?? progress.items)}
          />
          {state?.bytes ? (
            <Row label={t("size")} value={mb(state.bytes)} />
          ) : progress.bytesTotal > 0 ? (
            <Row label={t("size")} value={mb(progress.bytesTotal)} />
          ) : null}
          {(state?.importedAt ?? progress.importedAt) ? (
            <Row
              label={t("lastUpdate")}
              value={f.dateTime(
                (state?.importedAt ?? progress.importedAt) as string,
              )}
            />
          ) : null}
          {state ? (
            <Row
              label={t("updateKind")}
              value={
                state.deltaFrom === undefined
                  ? t("updateFull")
                  : t("updateDelta", { v: f.integer(state.deltaFrom) })
              }
            />
          ) : null}
        </dl>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            disabled={busy}
            onClick={() => void update()}
            data-testid="catalog-update"
          >
            {busy ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : (
              <RefreshCw aria-hidden />
            )}
            {progress.status === "paused" ? t("downloadNow") : t("updateNow")}
          </Button>
          {ready && can(role, "settings.manage") ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setRemoving(true)}
              data-testid="catalog-remove"
            >
              <Trash2 aria-hidden />
              {t("remove")}
            </Button>
          ) : null}
        </div>
        <p
          className="text-xs text-muted-foreground"
          data-testid="catalog-source"
        >
          {t("source")}
        </p>
      </section>

      {editor && toCheck !== undefined ? (
        <Link
          href="/pharmacy/review"
          className="flex items-center gap-3 rounded-xl border bg-card p-4 hover:bg-muted/40"
          data-testid="open-review"
        >
          <span className="min-w-0 flex-1">
            <span className="block font-medium">{t("reviewLink")}</span>
            <span className="block text-sm text-muted-foreground">
              {t("reviewLinkBody", { n: f.integer(toCheck) })}
            </span>
          </span>
          <ChevronRight
            className="size-5 shrink-0 text-muted-foreground rtl:rotate-180"
            aria-hidden
          />
        </Link>
      ) : null}

      {editor && ready ? <LinkProducts /> : null}

      {ready ? <CatalogMisses /> : null}

      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("removeTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("removeBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void remove()}>
              {t("remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
