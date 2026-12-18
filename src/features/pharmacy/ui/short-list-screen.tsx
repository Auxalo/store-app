"use client";

import { ClipboardList, Phone, Plus } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { EmptyState } from "@/components/shared/empty-state";
import { ListError, LoadMore } from "@/components/shared/load-more";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCommand, useList, useTotals } from "@/data/hooks";
import type { ShortListItem } from "@/db/local/types";
import { useFormat } from "@/i18n/use-format";
import {
  canMoveShortList,
  hasUnusedAdvance,
  type ShortListStatus,
} from "@/lib/short-list";
import { cn } from "@/lib/utils";
import type { ShortListPrefill } from "@/stores/counter-ui";
import { ShortListAddDialog } from "./short-list-add";

const FILTERS = ["wanted", "open", "ordered", "done", "all"] as const;
type Filter = (typeof FILTERS)[number];

const STATUS_STYLE: Record<ShortListStatus, string> = {
  open: "border-amber-500/50 text-amber-700",
  ordered: "border-primary/50 text-primary",
  done: "text-muted-foreground",
};

/**
 * "ঘাটতি খাতা" (the short list, plan §7.6): what customers asked for that the shop did not have,
 * newest first. Any staff member adds to it (here, or "ঘাটতিতে যোগ" at the counter) and moves a row
 * on: open → ordered → done (a received purchase closes its product's rows by itself). An advance
 * shows until the sale that used it.
 */
export function ShortListScreen() {
  const t = useTranslations("pharmacy.shortList");
  const f = useFormat();
  const { role } = useProfile();
  const [filter, setFilter] = useState<Filter>("wanted");
  const [adding, setAdding] = useState<ShortListPrefill | null>(null);
  const list = useList("shortList", { status: filter });
  const totals = useTotals("shortList", { status: "all", advanceOnly: true });
  const rows = list.items as ShortListItem[];
  const waiting = totals?.advance ?? 0;
  const ordersToo = can(role, "purchase.manage");

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <ClipboardList className="size-5 text-primary" aria-hidden />
          {t("title")}
        </h2>
        <div className="flex gap-2">
          {ordersToo ? (
            <Button variant="outline" asChild>
              <Link href="/pharmacy/orders">{t("todaysOrder")}</Link>
            </Button>
          ) : null}
          <Button
            onClick={() => setAdding({ name: "" })}
            data-testid="short-list-new"
          >
            <Plus aria-hidden />
            {t("add")}
          </Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">{t("screenHint")}</p>

      <div
        role="tablist"
        aria-label={t("filter")}
        className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5"
      >
        {FILTERS.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={filter === s}
            onClick={() => setFilter(s)}
            className={cn(
              "h-8 shrink-0 rounded-full border px-3.5 text-sm font-medium transition-colors",
              filter === s
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-background text-muted-foreground hover:bg-muted",
            )}
            data-testid={`short-list-filter-${s}`}
          >
            {t(`filters.${s}`)}
          </button>
        ))}
      </div>

      {waiting > 0 ? (
        <p
          className="rounded-lg border border-primary/30 bg-primary/5 p-2 text-sm"
          data-testid="short-list-advances"
        >
          {t("advancesWaiting", { value: f.money(waiting) })}
        </p>
      ) : null}

      {list.status === "error" ? (
        <ListError onRetry={list.refetch} />
      ) : list.status === "loading" ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <EmptyState icon={ClipboardList} title={t("empty")} />
      ) : (
        <ul className="flex flex-col gap-2" data-testid="short-list">
          {rows.map((row) => (
            <ShortListRow key={row.id} row={row} />
          ))}
        </ul>
      )}
      <LoadMore list={list} />

      <ShortListAddDialog prefill={adding} onClose={() => setAdding(null)} />
    </div>
  );
}

function ShortListRow({ row }: { row: ShortListItem }) {
  const t = useTranslations("pharmacy.shortList");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const [busy, setBusy] = useState(false);
  const advance = row.advance ?? 0;

  async function move(to: ShortListStatus) {
    setBusy(true);
    try {
      if (to === "done")
        await run("shortList.close", { ids: [row.id], purchaseId: null });
      else
        await run(
          "shortList.update",
          { id: row.id, changes: { status: to } },
          { baseVersion: row.version },
        );
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      className="flex flex-col gap-2 rounded-xl border bg-card p-3"
      data-testid="short-list-row"
      data-status={row.status}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">
            {row.name}
            {row.qtyText ? (
              <span className="ms-2 text-sm font-normal text-muted-foreground">
                {row.qtyText}
              </span>
            ) : null}
          </p>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span>{f.dateTime(row.createdAt)}</span>
            {row.customerPhone ? (
              <a
                href={`tel:${row.customerPhone}`}
                className="inline-flex items-center gap-1"
              >
                <Phone className="size-3" aria-hidden />
                {row.customerPhone}
              </a>
            ) : null}
            {row.note ? <span>{row.note}</span> : null}
          </p>
        </div>
        <Badge
          variant="outline"
          className={cn("shrink-0", STATUS_STYLE[row.status])}
        >
          {t(`status.${row.status}`)}
        </Badge>
      </div>
      {advance > 0 ? (
        <p className="text-xs">
          {hasUnusedAdvance(row) ? (
            <Badge variant="secondary" data-testid="short-list-advance-badge">
              {t("advanceBadge", { value: f.money(advance) })}
            </Badge>
          ) : (
            <span className="text-muted-foreground">
              {t("advanceUsed", { value: f.money(advance) })}
            </span>
          )}
        </p>
      ) : null}
      {row.closedBy ? (
        <Link
          href={`/purchases/view?id=${row.closedBy}`}
          className="text-xs text-primary hover:underline"
        >
          {t("closedByPurchase")}
        </Link>
      ) : null}
      {row.status !== "done" ? (
        <div className="flex flex-wrap gap-2">
          {canMoveShortList(row.status, "ordered") ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void move("ordered")}
              data-testid="short-list-ordered"
            >
              {t("markOrdered")}
            </Button>
          ) : null}
          {canMoveShortList(row.status, "open") ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void move("open")}
            >
              {t("markOpen")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void move("done")}
            data-testid="short-list-done"
          >
            {t("markDone")}
          </Button>
        </div>
      ) : null}
    </li>
  );
}
