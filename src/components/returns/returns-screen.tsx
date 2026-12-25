"use client";

import { Undo2 } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { EmptyState } from "@/components/shared/empty-state";
import { lazyPart } from "@/components/shared/lazy-part";
import {
  type FilterValues,
  ListToolbar,
} from "@/components/shared/list-toolbar";
import { ListError, LoadMore } from "@/components/shared/load-more";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useList, useTotals } from "@/data/hooks";
import type { ReturnDoc } from "@/db/local/types";
import { useBusinessType } from "@/hooks/use-business-type";
import { useFormat } from "@/i18n/use-format";
import { cn } from "@/lib/utils";

// Returns without an invoice (a pharmacy's owner or manager).
const NoInvoiceReturnButton = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/no-invoice-return").then(
        (m) => m.NoInvoiceReturnButton,
      ),
    ),
  { ssr: false },
);
const NoInvoiceReturnView = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/no-invoice-return").then(
        (m) => m.NoInvoiceReturnView,
      ),
    ),
  { ssr: false },
);

/** The page a return opens: its sale or purchase, or a company return's own. Null: it has none. */
function hrefOf(r: { id: string; kind: string; refId: string }): string | null {
  if (r.kind === "sale") return r.refId ? `/sales/view?id=${r.refId}` : null;
  return r.refId
    ? `/purchases/view?id=${r.refId}`
    : `/pharmacy/returns/view?id=${r.id}`;
}

const NONE = "all";
const SORTS = ["newest", "oldest", "total"] as const;

/** All returns. New returns start from the sale or purchase they belong to. */
export function ReturnsScreen() {
  const t = useTranslations();
  const f = useFormat();
  const pharmacy = useBusinessType() === "pharmacy";
  const [opened, setOpened] = useState<ReturnDoc | null>(null);
  const [sort, setSort] = useState<(typeof SORTS)[number]>("newest");
  const [filters, setFilters] = useState<FilterValues>({ kind: NONE });

  const params = {
    kind: filters.kind as "all" | "sale" | "purchase",
    from: filters.from as string | undefined,
    to: filters.to as string | undefined,
    sort,
  };
  const list = useList("returns", params);
  const totals = useTotals("returns", params);
  const filtered = filters.kind !== NONE || !!filters.from || !!filters.to;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
      {pharmacy ? <NoInvoiceReturnButton /> : null}
      <ListToolbar
        fields={[
          {
            kind: "dates",
            fromKey: "from",
            toKey: "to",
            label: t("list.dates"),
          },
          {
            kind: "choice",
            key: "kind",
            label: t("returns.filterKind"),
            none: NONE,
            options: [
              { value: NONE, label: t("returns.kindAll") },
              { value: "sale", label: t("returns.saleKind") },
              { value: "purchase", label: t("returns.purchaseKind") },
            ],
          },
        ]}
        values={filters}
        onValue={(key, value) => setFilters((c) => ({ ...c, [key]: value }))}
        sort={sort}
        sortOptions={SORTS.map((s) => ({
          value: s,
          label: t(`list.sorts.${s}`),
        }))}
        onSort={(v) => setSort(v as (typeof SORTS)[number])}
        onClear={() => setFilters({ kind: NONE })}
      />

      {totals && totals.count > 0 ? (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span data-testid="return-count">
            {t("returns.count", {
              count: totals.count,
              n: f.integer(totals.count),
            })}
          </span>
          <span
            className="flex flex-col items-end font-semibold text-foreground sm:flex-row sm:gap-3"
            data-testid="return-totals"
          >
            {filters.kind !== "purchase" && (totals.saleTotal ?? 0) > 0 ? (
              <span>
                {t("returns.saleTotal")} {f.money(totals.saleTotal ?? 0)}
              </span>
            ) : null}
            {filters.kind !== "sale" && (totals.purchaseTotal ?? 0) > 0 ? (
              <span>
                {t("returns.purchaseTotal")}{" "}
                {f.money(totals.purchaseTotal ?? 0)}
              </span>
            ) : null}
          </span>
        </div>
      ) : null}

      {list.status === "error" ? (
        <ListError onRetry={list.refetch} />
      ) : list.status === "loading" ? (
        <Skeleton className="h-16 w-full" />
      ) : list.items.length === 0 ? (
        <EmptyState
          icon={Undo2}
          title={filtered ? t("list.noMatch") : t("returns.empty")}
        />
      ) : (
        <ul
          className={cn(
            "flex flex-col gap-2",
            list.isRefreshing && "opacity-60",
          )}
        >
          {list.items.map((r) => {
            const href = hrefOf(r);
            const row =
              "flex w-full items-center gap-3 rounded-xl border bg-card p-3 text-start hover:bg-muted/50";
            const body = (
              <>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {r.returnNo}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {f.dateTime(r.createdAt)}
                    {r.refNo ? ` · ${r.refNo}` : ""}
                    {r.partyName ? ` · ${r.partyName}` : ""}
                  </span>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <span
                    className={cn(
                      "font-semibold",
                      r.status === "voided" &&
                        "line-through text-muted-foreground",
                    )}
                  >
                    {f.money(r.total)}
                  </span>
                  {r.status === "voided" ? (
                    <Badge variant="destructive">{t("returns.voided")}</Badge>
                  ) : null}
                  <Badge variant="secondary">
                    {r.kind === "sale"
                      ? t("returns.saleKind")
                      : t("returns.purchaseKind")}
                  </Badge>
                </span>
              </>
            );
            return (
              <li key={r.id}>
                {href ? (
                  <Link href={href} className={row} data-testid="return-row">
                    {body}
                  </Link>
                ) : (
                  <button
                    type="button"
                    className={row}
                    onClick={() => setOpened(r as unknown as ReturnDoc)}
                    data-testid="return-row"
                  >
                    {body}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <LoadMore list={list} />
      {pharmacy && opened ? (
        <NoInvoiceReturnView ret={opened} onClose={() => setOpened(null)} />
      ) : null}
    </div>
  );
}
