"use client";

import { Package } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "@/components/shared/empty-state";
import { ListError, LoadMore } from "@/components/shared/load-more";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useList } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import type {
  CatalogCompanyRow,
  CatalogGenericRow,
  PharmacyProduct,
  Product,
} from "@/db/local/types";
import { useProductsOf } from "@/hooks/use-batches";
import { usePackQty } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { normalizeSearch } from "@/lib/search";
import { cn } from "@/lib/utils";
import { getCatalogDb } from "../catalog/db";
import { CustomBadge } from "./catalog-ui";
import { loadAllPharmacy } from "./medicine-records";

const ALL = "all";

type Quick = "all" | "custom" | "review";

interface Filter {
  quick: Quick;
  companyId: string;
  genericId: string;
  shelf: string;
}

const NONE: Filter = {
  quick: "all",
  companyId: ALL,
  genericId: ALL,
  shelf: ALL,
};

const active = (f: Filter) =>
  f.quick !== "all" ||
  f.companyId !== ALL ||
  f.genericId !== ALL ||
  f.shelf !== ALL;

/** What the products toolbar above asks for (search, category, active, stock): the results keep to it. */
export interface ToolbarNarrowing {
  q: string;
  categoryId?: string;
  active?: "all" | "active" | "inactive";
  stock?: "all" | "low" | "out";
}

/** Whether a medicine's product fits the toolbar's search and filters. */
export function fitsToolbar(p: Product, n: ToolbarNarrowing): boolean {
  if (
    n.categoryId === "none"
      ? !!p.categoryId
      : n.categoryId && p.categoryId !== n.categoryId
  )
    return false;
  if (n.active === "active" && p.isActive === false) return false;
  if (n.active === "inactive" && p.isActive !== false) return false;
  if (n.stock === "out" && p.stock > 0) return false;
  if (
    n.stock === "low" &&
    !(
      p.stock <= 0 ||
      (p.lowStockThreshold > 0 && p.stock <= p.lowStockThreshold)
    )
  )
    return false;
  const words = normalizeSearch(n.q).split(" ").filter(Boolean);
  if (words.length === 0) return true;
  const text = normalizeSearch(
    [p.name, p.nameBn, p.sku, p.barcode, p.aliases].filter(Boolean).join(" "),
  );
  return words.every((w) => text.includes(w));
}

/** The choices the shop's medicines offer: their companies, generics and racks (with names). */
export function useChoices() {
  const mode = useDataMode();
  const [choices, setChoices] = useState<{
    companies: Array<{ id: string; name: string }>;
    /** Companies typed by the shop, for medicines the catalog does not have. */
    typedCompanies: string[];
    generics: Array<{ id: string; name: string }>;
    shelves: string[];
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const records = await loadAllPharmacy(
        mode === "online" ? "online" : "offline",
      );
      const companyIds = new Set<string>();
      const genericIds = new Set<string>();
      const shelves = new Map<string, string>();
      const typed = new Map<string, string>();
      for (const r of records) {
        if (r.deletedAt) continue;
        if (r.companyId) companyIds.add(r.companyId);
        else if (r.company?.trim())
          typed.set(normalizeSearch(r.company), r.company.trim());
        for (const g of r.genericIds ?? []) genericIds.add(g);
        const shelf = r.shelf?.trim();
        if (shelf) shelves.set(shelf.toLowerCase(), shelf);
      }
      const db = getCatalogDb();
      const [companies, generics] = await Promise.all([
        db.companies
          .bulkGet([...companyIds])
          .catch((): Array<CatalogCompanyRow | undefined> => []),
        db.generics
          .bulkGet([...genericIds])
          .catch((): Array<CatalogGenericRow | undefined> => []),
      ]);
      const byName = (a: { name: string }, b: { name: string }) =>
        a.name.localeCompare(b.name);
      if (cancelled) return;
      setChoices({
        companies: companies
          .filter((c): c is CatalogCompanyRow => !!c)
          .map((c) => ({ id: c.id, name: c.name }))
          .sort(byName),
        typedCompanies: [...typed.values()].sort((a, b) => a.localeCompare(b)),
        generics: generics
          .filter((g): g is CatalogGenericRow => !!g)
          .map((g) => ({ id: g.id, name: g.name }))
          .sort(byName),
        shelves: [...shelves.values()].sort((a, b) => a.localeCompare(b)),
      });
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mode]);
  return choices;
}

/**
 * The medicines list's own filters (plan §15.1): company, generic, rack, "তালিকায় নেই" (custom
 * medicines, possibly unregistered) and "যাচাই বাকি" (quick-added at the counter, for a manager to
 * check). They filter the pharmacy records; the products list below gives way to their results.
 */
export function MedicineFilters({
  onActiveChange,
  narrowing,
  resetKey,
}: {
  onActiveChange: (active: boolean) => void;
  /** The products toolbar's search and filters: the results keep to them too. */
  narrowing: ToolbarNarrowing;
  /** Changes when the toolbar's "clear" is pressed: the medicine filter clears with it. */
  resetKey: number;
}) {
  const t = useTranslations("pharmacy.filters");
  const [filter, setFilter] = useState<Filter>(NONE);
  // biome-ignore lint/correctness/useExhaustiveDependencies: cleared each time the toolbar is
  useEffect(() => setFilter(NONE), [resetKey]);
  const choices = useChoices();
  const on = active(filter);
  useEffect(() => onActiveChange(on), [on, onActiveChange]);

  const set = (patch: Partial<Filter>) =>
    setFilter((f) => ({ ...f, ...patch }));
  const chips: Array<{ id: Quick; label: string }> = [
    { id: "all", label: t("all") },
    { id: "custom", label: t("custom") },
    { id: "review", label: t("review") },
  ];
  const select = (
    key: "companyId" | "genericId" | "shelf",
    label: string,
    options: Array<{ id: string; name: string }>,
  ) =>
    options.length > 0 ? (
      <Select value={filter[key]} onValueChange={(v) => set({ [key]: v })}>
        <SelectTrigger
          className="h-8 w-auto min-w-28 max-w-48 text-xs"
          aria-label={label}
          data-testid={`medicine-filter-${key}`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{label}</SelectItem>
          {options.map((o) => (
            <SelectItem key={o.id} value={o.id}>
              {o.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : null;

  return (
    <>
      <div
        className="no-scrollbar -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-1"
        data-testid="medicine-filters"
      >
        {chips.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={filter.quick === c.id}
            onClick={() => set({ quick: c.id })}
            className={cn(
              "h-8 shrink-0 rounded-full border px-3 text-xs transition-colors",
              filter.quick === c.id
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-card hover:bg-muted",
            )}
            data-testid={`medicine-filter-${c.id}`}
          >
            {c.label}
          </button>
        ))}
        {select("companyId", t("company"), choices?.companies ?? [])}
        {select("genericId", t("generic"), choices?.generics ?? [])}
        {select(
          "shelf",
          t("shelf"),
          (choices?.shelves ?? []).map((s) => ({ id: s, name: s })),
        )}
        {on ? (
          <button
            type="button"
            className="h-8 shrink-0 px-2 text-xs text-primary hover:underline"
            onClick={() => setFilter(NONE)}
          >
            {t("clear")}
          </button>
        ) : null}
      </div>
      {on ? <FilteredMedicines filter={filter} narrowing={narrowing} /> : null}
    </>
  );
}

function FilteredMedicines({
  filter,
  narrowing,
}: {
  filter: Filter;
  narrowing: ToolbarNarrowing;
}) {
  const t = useTranslations("pharmacy.filters");
  const f = useFormat();
  const packQty = usePackQty();
  const params = {
    ...(filter.quick === "custom" ? { catalogId: "none" } : {}),
    ...(filter.quick === "review" ? { review: true } : {}),
    ...(filter.companyId !== ALL ? { companyId: filter.companyId } : {}),
    ...(filter.genericId !== ALL ? { genericId: filter.genericId } : {}),
    ...(filter.shelf !== ALL ? { shelf: filter.shelf } : {}),
  };
  const list = useList("pharmacyProducts", params, { pageSize: 60 });
  const records = list.items as unknown as PharmacyProduct[];
  const ids = useMemo(() => records.map((r) => r.productId), [records]);
  const products = useProductsOf(ids);

  if (list.status === "error") return <ListError onRetry={list.refetch} />;
  if (list.status === "loading" || (ids.length > 0 && !products))
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-[68px] w-full" />
        ))}
      </div>
    );
  const shown = records.filter((r) => {
    const p = products?.get(r.productId);
    return !!p && !p.deletedAt && fitsToolbar(p, narrowing);
  });
  if (shown.length === 0 && !list.hasMore)
    return <EmptyState icon={Package} title={t("empty")} />;
  return (
    <div className="flex flex-col gap-2" data-testid="medicine-filtered">
      {shown.map((r) => {
        const p = products?.get(r.productId);
        if (!p) return null;
        return (
          <Link
            key={r.id}
            href={`/products/view?id=${p.id}`}
            className={cn(
              "flex min-h-[68px] items-center gap-3 rounded-xl border bg-card px-3 hover:bg-muted/50",
              !p.isActive && "opacity-60",
            )}
            data-testid="medicine-row"
          >
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="truncate font-medium">{p.name}</span>
                {r.catalogId ? null : <CustomBadge />}
                {r.review ? (
                  <span className="rounded-full bg-amber-500/15 px-1.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                    {t("review")}
                  </span>
                ) : null}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                {[r.shelf, r.generic].filter(Boolean).join(" · ")}
              </span>
            </span>
            <span className="flex shrink-0 flex-col items-end text-end">
              <span className="font-semibold">{f.money(p.sellingPrice)}</span>
              <span className="text-sm">{packQty(p.stock, p)}</span>
            </span>
          </Link>
        );
      })}
      <LoadMore list={list} testId="medicine-load-more" />
    </div>
  );
}
