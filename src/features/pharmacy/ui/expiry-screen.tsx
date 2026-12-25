"use client";

import { CalendarClock, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { PackQtyInput } from "@/components/products/pack-qty-input";
import { EmptyState } from "@/components/shared/empty-state";
import { ListError, LoadMore } from "@/components/shared/load-more";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCommand, useList } from "@/data/hooks";
import type { Batch, Product } from "@/db/local/types";
import {
  type PharmacyReports,
  useBatchesOf,
  useBatchReports,
  useExpiryText,
  useProductsOf,
  useShopToday,
} from "@/hooks/use-batches";
import { usePackQty } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import {
  addDays,
  expiryState,
  NEAR_EXPIRY_DAYS,
  NO_EXPIRY,
} from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { cn } from "@/lib/utils";
import type { ExpiryBucket } from "@/reports/batches";
import { usePharmacyCheck } from "@/stores/pharmacy-check";
import { shelfBatches, shelfFixes } from "../core/shelf-check";

/**
 * The expiry screen (pharmacy, "মেয়াদ"): stock by the month it expires, what has already expired
 * (written off from here), the weekly shelf check, and stock problems with the sales the server
 * flagged. Loaded only for a pharmacy.
 */
export function ExpiryScreen() {
  const t = useTranslations("pharmacy.expiry");
  const reports = useBatchReports();
  const [tab, setTab] = useState("months");
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="w-full">
          <TabsTrigger value="months" data-testid="tab-months">
            {t("tabs.months")}
          </TabsTrigger>
          <TabsTrigger value="expired" data-testid="tab-expired">
            {t("tabs.expired")}
          </TabsTrigger>
          <TabsTrigger value="check" data-testid="tab-check">
            {t("tabs.check")}
          </TabsTrigger>
          <TabsTrigger value="problems" data-testid="tab-problems">
            {t("tabs.problems")}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="months" className="mt-3">
          <MonthsTab reports={reports} />
        </TabsContent>
        <TabsContent value="expired" className="mt-3">
          {tab === "expired" ? <ExpiredTab /> : null}
        </TabsContent>
        <TabsContent value="check" className="mt-3">
          {tab === "check" ? <ShelfCheckTab /> : null}
        </TabsContent>
        <TabsContent value="problems" className="mt-3">
          <ProblemsTab reports={reports} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** The days a bucket of the expiry report covers. */
function bucketRange(
  key: string,
  today: string,
  months: string[],
): { expiryFrom?: string; expiryTo?: string } | null {
  if (key === "expired") return { expiryTo: addDays(today, -1) };
  if (key === "none") return { expiryFrom: NO_EXPIRY, expiryTo: NO_EXPIRY };
  if (key === "later") {
    const last = months[months.length - 1];
    return {
      expiryFrom: addDays(`${monthAfter(last)}-01`, 0),
      expiryTo: addDays(NO_EXPIRY, -1),
    };
  }
  if (/^\d{4}-\d{2}$/.test(key)) {
    const from = `${key}-01`;
    return {
      expiryFrom: from < today ? today : from,
      expiryTo: addDays(`${monthAfter(key)}-01`, -1),
    };
  }
  return null;
}

function monthAfter(month: string): string {
  let y = Number(month.slice(0, 4));
  let m = Number(month.slice(5, 7)) + 1;
  if (m > 12) {
    m = 1;
    y += 1;
  }
  return `${y}-${String(m).padStart(2, "0")}`;
}

function useMonthLabel() {
  const t = useTranslations("pharmacy.expiry");
  const f = useFormat();
  return useMemo(() => {
    const fmt = new Intl.DateTimeFormat(f.tag, {
      month: "short",
      year: "2-digit",
      timeZone: "UTC",
    });
    return (key: string) =>
      /^\d{4}-\d{2}$/.test(key)
        ? fmt.format(new Date(`${key}-01T00:00:00Z`))
        : t(`buckets.${key}` as never);
  }, [f.tag, t]);
}

function MonthsTab({ reports }: { reports: PharmacyReports | undefined }) {
  const t = useTranslations("pharmacy.expiry");
  const f = useFormat();
  const label = useMonthLabel();
  const [chosen, setChosen] = useState<string | null>(null);
  if (!reports) return <Skeleton className="h-24 w-full" />;
  const months = reports.expiry
    .map((b) => b.key)
    .filter((k) => /^\d{4}-\d{2}$/.test(k));
  const buckets = reports.expiry;
  const key = chosen ?? buckets.find((b) => b.count > 0)?.key ?? null;
  const bucket = buckets.find((b) => b.key === key);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1.5" data-testid="expiry-buckets">
        {buckets.map((b: ExpiryBucket) => (
          <button
            key={b.key}
            type="button"
            onClick={() => setChosen(b.key)}
            className={cn(
              "rounded-lg border px-2.5 py-1.5 text-start text-xs transition-colors hover:bg-muted",
              b.key === key && "border-primary bg-primary/5",
              b.key === "expired" &&
                b.count > 0 &&
                "border-destructive/50 text-destructive",
              b.count === 0 && "opacity-60",
            )}
            data-testid="expiry-bucket"
            data-key={b.key}
          >
            <span className="block font-medium">{label(b.key)}</span>
            <span className="block text-muted-foreground">
              {f.integer(b.count)}
              {b.worth.mrp > 0 ? ` · ${f.money(b.worth.mrp)}` : ""}
            </span>
          </button>
        ))}
      </div>
      {bucket && key ? (
        key === "unknown" ? (
          <p className="rounded-lg border p-3 text-sm text-muted-foreground">
            {t("unknownHint", { n: f.integer(bucket.count) })}{" "}
            <Link
              href="/purchases/new?mode=opening"
              className="font-medium text-primary hover:underline"
            >
              {t("enterOpening")}
            </Link>
          </p>
        ) : (
          <BatchList
            key={key}
            range={bucketRange(key, reports.today, months)}
            today={reports.today}
          />
        )
      ) : (
        <EmptyState icon={CalendarClock} title={t("nothing")} />
      )}
    </div>
  );
}

/** Product names (and units) for a list of rows. */
function useNames(ids: string[]) {
  const unique = useMemo(() => [...new Set(ids)].sort(), [ids]);
  return useProductsOf(unique);
}

function BatchList({
  range,
  today,
  writeOff,
}: {
  range: { expiryFrom?: string; expiryTo?: string } | null;
  today: string;
  writeOff?: boolean;
}) {
  const t = useTranslations("pharmacy.expiry");
  const f = useFormat();
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  const list = useList(
    "batches",
    { ...(range ?? {}), stock: "in", status: "current", sort: "expiry" },
    { pageSize: 50 },
  );
  const items = (list.items as Batch[]).filter((b) => b.qty > 0);
  const ids = useMemo(() => items.map((b) => b.productId), [items]);
  const products = useNames(ids);
  if (list.status === "error") return <ListError onRetry={list.refetch} />;
  if (list.status === "loading") return <Skeleton className="h-24 w-full" />;
  if (items.length === 0)
    return <EmptyState icon={CheckCircle2} title={t("nothing")} />;
  return (
    <div className="flex flex-col gap-2">
      {writeOff ? <WriteOffAll batches={items} products={products} /> : null}
      <ul
        className="divide-y rounded-xl border bg-card"
        data-testid="expiry-batches"
      >
        {items.map((b) => {
          const p = products?.get(b.productId);
          const state = expiryState(b.expiry, today);
          return (
            <li
              key={b.id}
              className="flex items-center gap-3 p-3 text-sm"
              data-testid="expiry-batch"
            >
              <div className="min-w-0 flex-1">
                <Link
                  href={`/products/view?id=${encodeURIComponent(b.productId)}`}
                  className="block truncate font-medium hover:underline"
                >
                  {p?.name ?? "…"}
                </Link>
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono">{b.batchNo || "—"}</span>
                  {" · "}
                  <span
                    className={cn(
                      state === "near" && "text-amber-600",
                      state === "expired" && "text-destructive",
                    )}
                  >
                    {expiryText(b.expiry)}
                  </span>
                  {b.status !== "active" ? ` · ${t("setAside")}` : ""}
                </p>
              </div>
              <span className="shrink-0 text-end">
                <span className="block font-semibold">
                  {p ? packQty(b.qty, p) : f.qty(b.qty)}
                </span>
              </span>
              {writeOff && p ? <WriteOffButton batch={b} product={p} /> : null}
            </li>
          );
        })}
      </ul>
      <LoadMore list={list} />
    </div>
  );
}

function useWriteOff() {
  const run = useCommand();
  return (batch: Batch) => {
    const id = newId();
    return run("stock.adjust", {
      id,
      productId: batch.productId,
      movementId: `${id}:m0`,
      type: "damage",
      qtyDelta: -batch.qty,
      note: "",
      batchId: batch.id,
      reason: "expired",
    });
  };
}

function WriteOffButton({ batch }: { batch: Batch; product: Product }) {
  const t = useTranslations("pharmacy.expiry");
  const refusal = useRefusalText();
  const writeOff = useWriteOff();
  const [saving, setSaving] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={saving}
      onClick={async () => {
        setSaving(true);
        try {
          await writeOff(batch);
          toast.success(t("writtenOff"));
        } catch (error) {
          toast.error(refusal(error));
        } finally {
          setSaving(false);
        }
      }}
      data-testid="write-off"
    >
      {t("writeOff")}
    </Button>
  );
}

function WriteOffAll({
  batches,
  products,
}: {
  batches: Batch[];
  products: Map<string, Product> | undefined;
}) {
  const t = useTranslations("pharmacy.expiry");
  const f = useFormat();
  const refusal = useRefusalText();
  const writeOff = useWriteOff();
  const [saving, setSaving] = useState(false);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
      <span>
        {t("expiredHint")}{" "}
        <Link
          href="/pharmacy/returns/new"
          className="font-medium text-primary hover:underline"
        >
          {t("companyReturn")}
        </Link>
      </span>
      <Button
        size="sm"
        variant="destructive"
        disabled={saving || !products}
        onClick={async () => {
          setSaving(true);
          let done = 0;
          try {
            for (const b of batches) {
              await writeOff(b);
              done += 1;
            }
            toast.success(t("writtenOffN", { n: f.integer(done) }));
          } catch (error) {
            toast.error(refusal(error));
          } finally {
            setSaving(false);
          }
        }}
        data-testid="write-off-all"
      >
        {t("writeOffAll", { n: f.integer(batches.length) })}
      </Button>
    </div>
  );
}

function ExpiredTab() {
  const today = useShopToday();
  return (
    <BatchList
      range={{ expiryTo: addDays(today, -1) }}
      today={today}
      writeOff
    />
  );
}

/**
 * The weekly check: every batch that expires within 90 days (or already has), grouped by medicine.
 * Count the shelf and type what is there; saving records moves or corrections (see shelfFixes).
 */
function ShelfCheckTab() {
  const t = useTranslations("pharmacy.expiry");
  const f = useFormat();
  const today = useShopToday();
  const lastCheck = usePharmacyCheck((s) => s.lastCheck);
  const markChecked = usePharmacyCheck((s) => s.markChecked);
  const list = useList(
    "batches",
    {
      expiryTo: addDays(today, NEAR_EXPIRY_DAYS),
      stock: "in",
      status: "current",
      sort: "expiry",
    },
    { pageSize: 200 },
  );
  // Near batches the app has at 0 too (the shelf may still hold them: FEFO drift, plan §9.5).
  const empty = useList(
    "batches",
    {
      expiryFrom: today,
      expiryTo: addDays(today, NEAR_EXPIRY_DAYS),
      stock: "all",
      status: "current",
      sort: "expiry",
    },
    { pageSize: 200 },
  );
  const items = list.items as Batch[];
  const zero = empty.items as Batch[];
  const groups = useMemo(() => {
    const out = new Map<string, Batch[]>();
    const seen = new Set<string>();
    for (const b of [...items, ...zero]) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      const g = out.get(b.productId) ?? [];
      g.push(b);
      out.set(b.productId, g);
    }
    return [...out.entries()];
  }, [items, zero]);
  const ids = useMemo(() => groups.map(([id]) => id), [groups]);
  const products = useNames(ids);

  if (list.status === "error") return <ListError onRetry={list.refetch} />;
  if (list.status === "loading" || !products)
    return <Skeleton className="h-24 w-full" />;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p className="text-muted-foreground">
          {t("checkHint")}{" "}
          {lastCheck
            ? t("lastCheck", { date: f.date(`${lastCheck}T12:00:00Z`) })
            : t("neverChecked")}
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            markChecked(today);
            toast.success(t("checkDone"));
          }}
          data-testid="check-done"
        >
          {t("markChecked")}
        </Button>
      </div>
      {groups.length === 0 ? (
        <EmptyState icon={CheckCircle2} title={t("nothing")} />
      ) : (
        groups.map(([productId, batches]) => {
          const p = products.get(productId);
          return p ? (
            <ShelfGroup key={productId} product={p} batches={batches} />
          ) : null;
        })
      )}
      <LoadMore list={list} />
    </div>
  );
}

function ShelfGroup({
  product,
  batches: near,
}: {
  product: Product;
  batches: Batch[];
}) {
  const t = useTranslations("pharmacy.expiry");
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  const run = useCommand();
  const refusal = useRefusalText();
  const today = useShopToday();
  // Every batch of the medicine that may be on the shelf, later expiries included: a count that
  // matches in total then moves stock between them instead of correcting one up from nothing.
  const all = useBatchesOf([product.id])?.get(product.id);
  const batches = useMemo(
    () => shelfBatches(all ?? near, today),
    [all, near, today],
  );
  const [counted, setCounted] = useState<Map<string, number>>(new Map());
  const [saving, setSaving] = useState(false);
  const fixes = shelfFixes(batches, counted);

  async function save() {
    setSaving(true);
    try {
      for (const fix of fixes) {
        const id = newId();
        if (fix.kind === "transfer")
          await run("batch.transfer", {
            id,
            productId: product.id,
            fromBatchId: fix.fromBatchId,
            toBatchId: fix.toBatchId,
            qty: fix.qty,
            reason: "shelf_check",
            note: "",
          });
        else
          await run("stock.adjust", {
            id,
            productId: product.id,
            movementId: `${id}:m0`,
            type: "correction",
            qtyDelta: fix.qtyDelta,
            note: "",
            batchId: fix.batchId,
            reason: "shelf_check",
          });
      }
      setCounted(new Map());
      toast.success(t("checkSaved"));
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="flex flex-col gap-2 rounded-xl border bg-card p-3"
      data-testid="shelf-group"
    >
      <h3 className="font-medium">{product.name}</h3>
      <ul className="flex flex-col gap-2">
        {batches.map((b) => (
          <li key={b.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 flex-1">
              <span className="font-mono">{b.batchNo || "—"}</span>
              {" · "}
              <span
                className={cn(
                  expiryState(b.expiry, today) === "expired"
                    ? "text-destructive"
                    : expiryState(b.expiry, today) === "near"
                      ? "text-amber-600"
                      : undefined,
                )}
              >
                {expiryText(b.expiry)}
              </span>
              <span className="block text-xs text-muted-foreground">
                {t("appSays", { value: packQty(b.qty, product) })}
              </span>
            </span>
            <PackQtyInput
              product={product}
              value={counted.get(b.id) ?? b.qty}
              onValue={(q) => setCounted((m) => new Map(m).set(b.id, q))}
              aria-label={t("onShelf")}
              testId="shelf-qty"
            />
          </li>
        ))}
      </ul>
      {fixes.length > 0 ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {fixes[0].kind === "transfer" ? t("willMove") : t("willCorrect")}
          </p>
          <Button
            size="sm"
            disabled={saving}
            onClick={() => void save()}
            data-testid="shelf-save"
          >
            {t("saveCount")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function ProblemsTab({ reports }: { reports: PharmacyReports | undefined }) {
  const t = useTranslations("pharmacy.expiry");
  const f = useFormat();
  const packQty = usePackQty();
  const { role } = useProfile();
  const owner = can(role, "settings.manage");
  const problems = reports?.problems.problems ?? [];
  const ids = useMemo(() => problems.map((p) => p.productId), [problems]);
  const products = useNames(ids);
  if (!reports) return <Skeleton className="h-24 w-full" />;
  const exceptions = owner ? (reports.exceptions ?? []) : [];
  return (
    <div className="flex flex-col gap-4">
      {reports.problems.uncounted > 0 ? (
        <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          {t("uncounted", { n: f.integer(reports.problems.uncounted) })}{" "}
          <Link
            href="/purchases/new?mode=opening"
            className="font-medium text-primary hover:underline"
          >
            {t("enterOpening")}
          </Link>
        </p>
      ) : null}
      <section>
        <h3 className="mb-2 font-medium">{t("problemsTitle")}</h3>
        {problems.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noProblems")}</p>
        ) : (
          <ul
            className="divide-y rounded-xl border bg-card"
            data-testid="stock-problems"
          >
            {problems.map((p) => {
              const product = products?.get(p.productId);
              return (
                <li
                  key={`${p.kind}:${p.productId}:${p.batchId ?? ""}:${p.purchaseId ?? ""}`}
                  className="flex items-center gap-3 p-3 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/products/view?id=${encodeURIComponent(p.productId)}`}
                      className="block truncate font-medium hover:underline"
                    >
                      {product?.name ?? "…"}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      {t(`problem.${p.kind}` as never)}
                    </p>
                  </div>
                  {typeof p.qty === "number" ? (
                    <span className="shrink-0 font-semibold text-destructive">
                      {product ? packQty(p.qty, product) : f.qty(p.qty)}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {owner ? (
        <section>
          <h3 className="mb-2 font-medium">{t("exceptionsTitle")}</h3>
          {exceptions.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noExceptions")}</p>
          ) : (
            <ul
              className="divide-y rounded-xl border bg-card"
              data-testid="sale-exceptions"
            >
              {exceptions.map((e) => (
                <li
                  key={e.saleId}
                  className="flex items-center gap-3 p-3 text-sm"
                >
                  <Link
                    href={`/sales/view?id=${encodeURIComponent(e.saleId)}`}
                    className="min-w-0 flex-1 hover:underline"
                  >
                    <span className="block font-medium">{e.invoiceNo}</span>
                    <span className="block text-xs text-muted-foreground">
                      {f.dateTime(e.createdAt)} ·{" "}
                      {e.flags
                        .map((flag) =>
                          t.has(`flags.${flag}` as never)
                            ? t(`flags.${flag}` as never)
                            : flag,
                        )
                        .join(", ")}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}
