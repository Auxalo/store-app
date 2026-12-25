"use client";

import { PackageX, Plus } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { EmptyState } from "@/components/shared/empty-state";
import { ListError, LoadMore } from "@/components/shared/load-more";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useList } from "@/data/hooks";
import type { ReturnDoc } from "@/db/local/types";
import { useFormat } from "@/i18n/use-format";
import type { MoneyStuck } from "@/lib/company-returns";
import { cn } from "@/lib/utils";
import { useMoneyStuck } from "@/reports/use-company-returns";

const NEW_HREF = "/pharmacy/returns/new";
const viewHref = (id: string) =>
  `/pharmacy/returns/view?id=${encodeURIComponent(id)}`;

/**
 * Company returns, "কোম্পানি ফেরত" (plan §9.3): what is still owed for goods sent back ("আটকে থাকা
 * টাকা", by company and by age), and every return made. Loaded only for a pharmacy.
 */
export function CompanyReturnsScreen() {
  const t = useTranslations("pharmacy.companyReturns");
  const stuck = useMoneyStuck();
  const [tab, setTab] = useState("stuck");
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold">{t("title")}</h2>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Button asChild>
          <Link href={NEW_HREF} data-testid="new-company-return">
            <Plus aria-hidden />
            {t("new")}
          </Link>
        </Button>
      </div>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="w-full">
          <TabsTrigger value="stuck" data-testid="tab-stuck">
            {t("stuckTitle")}
          </TabsTrigger>
          <TabsTrigger value="all" data-testid="tab-all">
            {t("allTab")}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="stuck" className="mt-3">
          <StuckTab stuck={stuck} />
        </TabsContent>
        <TabsContent value="all" className="mt-3">
          {tab === "all" ? <AllTab stuck={stuck} /> : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function StuckTab({ stuck }: { stuck: MoneyStuck | undefined }) {
  const t = useTranslations("pharmacy.companyReturns");
  const f = useFormat();
  if (!stuck) return <Skeleton className="h-32 w-full" />;
  if (stuck.rows.length === 0)
    return (
      <EmptyState
        icon={PackageX}
        title={t("stuckEmpty")}
        hint={t("stuckEmptyHint")}
        testId="stuck-empty"
      />
    );
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-xl border border-l-4 border-l-amber-500 bg-card p-3">
        <p className="text-xs text-muted-foreground">{t("stuckTotal")}</p>
        <p className="text-2xl font-bold tabular-nums" data-testid="stuck-sum">
          {f.money(stuck.total)}
        </p>
      </div>
      <section>
        <h3 className="mb-2 text-sm font-medium">{t("byAge")}</h3>
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          {stuck.byAge.map((a) => (
            <li
              key={a.age}
              className={cn(
                "rounded-lg border bg-card p-2 text-sm",
                a.count === 0 && "opacity-60",
                a.count > 0 &&
                  (a.age === "91-180" || a.age === "180+") &&
                  "border-destructive/50",
              )}
              data-testid="stuck-age"
              data-age={a.age}
            >
              <span className="block text-xs text-muted-foreground">
                {t(`ages.${a.age}`)}
              </span>
              <span className="block font-semibold">{f.money(a.amount)}</span>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h3 className="mb-2 text-sm font-medium">{t("byCompany")}</h3>
        <ul className="divide-y rounded-xl border bg-card">
          {stuck.byCompany.map((c) => (
            <li
              key={`${c.companyId ?? ""}|${c.companyName}`}
              className="flex items-center justify-between gap-3 p-3 text-sm"
              data-testid="stuck-company"
            >
              <span className="min-w-0">
                <span className="block truncate font-medium">
                  {c.companyName || t("noCompany")}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {t("companyLine", {
                    count: c.count,
                    n: f.integer(c.count),
                    days: f.integer(c.oldestDays),
                  })}
                </span>
              </span>
              <span className="shrink-0 font-semibold">
                {f.money(c.amount)}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h3 className="mb-2 text-sm font-medium">{t("openReturns")}</h3>
        <ul className="flex flex-col gap-2">
          {stuck.rows.map((r) => (
            <li key={r.id}>
              <Link
                href={viewHref(r.id)}
                className="flex items-center gap-3 rounded-xl border bg-card p-3 text-sm hover:bg-muted/50"
                data-testid="stuck-row"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {r.companyName || r.supplierName || t("noCompany")}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {r.returnNo} · {f.date(`${r.day}T12:00:00Z`)} ·{" "}
                    {t("daysAgo", { n: f.integer(r.ageDays) })}
                  </span>
                </span>
                <span className="shrink-0 text-end">
                  <span className="block font-semibold">
                    {f.money(r.remaining)}
                  </span>
                  {r.remaining !== r.value ? (
                    <span className="block text-xs text-muted-foreground">
                      {t("ofValue", { value: f.money(r.value) })}
                    </span>
                  ) : null}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function AllTab({ stuck }: { stuck: MoneyStuck | undefined }) {
  const t = useTranslations("pharmacy.companyReturns");
  const f = useFormat();
  const list = useList("returns", { kind: "purchase", laterOnly: true });
  // What is still open comes with the money-stuck report; the rest is settled or cancelled.
  const open = useMemo(
    () => new Map((stuck?.rows ?? []).map((r) => [r.id, r.remaining])),
    [stuck],
  );
  if (list.status === "error") return <ListError onRetry={list.refetch} />;
  if (list.status === "loading") return <Skeleton className="h-24 w-full" />;
  const items = list.items as unknown as ReturnDoc[];
  if (items.length === 0)
    return (
      <EmptyState
        icon={PackageX}
        title={t("empty")}
        hint={t("emptyHint")}
        action={
          <Button asChild variant="outline" size="sm">
            <Link href={NEW_HREF}>{t("new")}</Link>
          </Button>
        }
      />
    );
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-2" data-testid="company-return-list">
        {items.map((r) => {
          const voided = r.status === "voided";
          const remaining = open.get(r.id);
          return (
            <li key={r.id}>
              <Link
                href={viewHref(r.id)}
                className="flex items-center gap-3 rounded-xl border bg-card p-3 text-sm hover:bg-muted/50"
                data-testid="company-return-row"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {r.companyName || r.partyName || t("noCompany")}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {r.returnNo} · {f.dateTime(r.createdAt)}
                    {r.repName ? ` · ${r.repName}` : ""}
                  </span>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <span
                    className={cn(
                      "font-semibold",
                      voided && "text-muted-foreground line-through",
                    )}
                  >
                    {f.money(r.total)}
                  </span>
                  {voided ? (
                    <Badge variant="destructive">{t("status.voided")}</Badge>
                  ) : !stuck ? null : remaining !== undefined ? (
                    <Badge variant="outline">{t("status.open")}</Badge>
                  ) : (
                    <Badge variant="secondary">{t("status.settled")}</Badge>
                  )}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      <LoadMore list={list} />
    </div>
  );
}
