"use client";

import { CalendarClock, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { MoneyField } from "@/components/pos/money-field";
import { useDueText } from "@/components/purchases/due-text";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCommand } from "@/data/hooks";
import type { CatalogCompanyRow, Supplier } from "@/db/local/types";
import { useFormat } from "@/i18n/use-format";
import type { DueState } from "@/lib/purchase-math";
import {
  MAX_COMMISSION_BP,
  MAX_VAT_BP,
  TP_MODES,
  type TpMode,
  tpModeOf,
} from "@/lib/tp-modes";
import { cn } from "@/lib/utils";
import type { SupplierDueRow } from "@/reports/supplier-dues";
import { useSupplierDues } from "@/reports/use-ordering";
import { getCatalogDb } from "../catalog/db";

/**
 * A pharmacy's supplier (plan §7.3, §7.6, §13.2; Phase 3): how their invoices print the TP (the
 * mode the purchase grid opens in, with their VAT or commission), the companies they bring (today's
 * order groups by company and names who to ask), and what the shop owes them by pay-by date.
 */

/** Most companies a supplier may list (the schema's limit). */
const MAX_COMPANIES = 100;

/** The catalog's companies on this device, by name (empty until the catalog has downloaded). */
function useCatalogCompanies(): CatalogCompanyRow[] {
  const [rows, setRows] = useState<CatalogCompanyRow[]>([]);
  useEffect(() => {
    let cancelled = false;
    getCatalogDb()
      .companies.toArray()
      .then((all) => {
        if (!cancelled)
          setRows(all.sort((a, b) => a.name.localeCompare(b.name, "en")));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return rows;
}

/** The supplier's purchasing settings: TP mode, VAT %, commission %, companies. */
export function SupplierTermsCard({ supplier }: { supplier: Supplier }) {
  const t = useTranslations("pharmacy.supplier");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const companies = useCatalogCompanies();
  const byId = useMemo(
    () => new Map(companies.map((c) => [c.id, c])),
    [companies],
  );
  const [mode, setMode] = useState<TpMode>(tpModeOf(supplier));
  const [vatBp, setVatBp] = useState<number | null>(supplier.vatBp ?? null);
  const [commissionBp, setCommissionBp] = useState<number | null>(
    supplier.commissionBp ?? null,
  );
  const [ids, setIds] = useState<string[]>(supplier.companyIds ?? []);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);

  const vatBad = vatBp !== null && vatBp > MAX_VAT_BP;
  const commissionBad =
    commissionBp !== null && commissionBp > MAX_COMMISSION_BP;
  const q = query.trim().toLowerCase();
  const matches =
    q === ""
      ? []
      : companies
          .filter(
            (c) =>
              !ids.includes(c.id) &&
              (c.name.toLowerCase().includes(q) ||
                c.short.toLowerCase().includes(q)),
          )
          .slice(0, 8);

  const changes: Record<string, unknown> = {};
  if (mode !== tpModeOf(supplier)) changes.tpMode = mode;
  if ((vatBp ?? 0) !== (supplier.vatBp ?? 0)) changes.vatBp = vatBp ?? 0;
  if ((commissionBp ?? 0) !== (supplier.commissionBp ?? 0))
    changes.commissionBp = commissionBp ?? 0;
  const before = supplier.companyIds ?? [];
  if (ids.length !== before.length || ids.some((id, i) => id !== before[i]))
    changes.companyIds = ids;
  const dirty = Object.keys(changes).length > 0;

  async function save() {
    if (!dirty || vatBad || commissionBad) return;
    setSaving(true);
    try {
      await run(
        "supplier.update",
        { id: supplier.id, changes: changes as never },
        { baseVersion: supplier.version },
      );
      toast.success(t("saved"));
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card data-testid="supplier-terms">
      <CardHeader>
        <CardTitle className="text-base">{t("title")}</CardTitle>
        <p className="text-sm text-muted-foreground">{t("hint")}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <label
            htmlFor="supplier-tp-mode"
            className="flex flex-col gap-1 text-xs text-muted-foreground"
          >
            {t("tpMode")}
            <Select value={mode} onValueChange={(v) => setMode(v as TpMode)}>
              <SelectTrigger
                id="supplier-tp-mode"
                className="w-full"
                data-testid="supplier-tp-mode"
                aria-label={t("tpMode")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TP_MODES.map((m) => (
                  <SelectItem key={m} value={m}>
                    {t(`tpModes.${m}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label
            htmlFor="supplier-vat"
            className="flex flex-col gap-1 text-xs text-muted-foreground"
          >
            {t("vat")}
            <MoneyField
              id="supplier-vat"
              value={vatBp}
              onValue={setVatBp}
              aria-invalid={vatBad}
              data-testid="supplier-vat"
            />
            {vatBad ? (
              <span className="text-destructive" role="alert">
                {t("badPercent", {
                  min: f.integer(0),
                  max: f.integer(MAX_VAT_BP / 100),
                })}
              </span>
            ) : null}
          </label>
          <label
            htmlFor="supplier-commission"
            className="flex flex-col gap-1 text-xs text-muted-foreground"
          >
            {t("commission")}
            <MoneyField
              id="supplier-commission"
              value={commissionBp}
              onValue={setCommissionBp}
              aria-invalid={commissionBad}
              data-testid="supplier-commission"
            />
            {commissionBad ? (
              <span className="text-destructive" role="alert">
                {t("badPercent", {
                  min: f.integer(0),
                  max: f.integer(MAX_COMMISSION_BP / 100),
                })}
              </span>
            ) : null}
          </label>
        </div>

        <div className="flex flex-col gap-2" data-testid="supplier-companies">
          <span className="text-sm">{t("companies")}</span>
          {ids.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5">
              {ids.map((id) => (
                <li
                  key={id}
                  className="inline-flex items-center gap-1 rounded-full border py-0.5 ps-2.5 pe-1 text-sm"
                  data-testid="supplier-company"
                >
                  {byId.get(id)?.name ?? id}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("removeCompany")}
                    onClick={() =>
                      setIds((list) => list.filter((x) => x !== id))
                    }
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {ids.length >= MAX_COMPANIES ? (
            <p className="text-xs text-muted-foreground">
              {t("tooManyCompanies", { n: f.integer(MAX_COMPANIES) })}
            </p>
          ) : (
            <>
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  companies.length > 0 ? t("findCompany") : t("noCompanies")
                }
                disabled={companies.length === 0}
                className="h-9"
                data-testid="supplier-company-search"
              />
              {matches.length > 0 ? (
                <ul className="flex flex-col">
                  {matches.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-start text-sm hover:bg-muted"
                        onClick={() => {
                          setIds((list) => [...list, c.id]);
                          setQuery("");
                        }}
                      >
                        <Plus className="size-3.5" aria-hidden />
                        {c.name}
                        {c.short ? (
                          <span className="text-xs text-muted-foreground">
                            {c.short}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </div>

        <Button
          className="self-end"
          disabled={!dirty || vatBad || commissionBad || saving}
          onClick={() => void save()}
          data-testid="supplier-terms-save"
        >
          {t("save")}
        </Button>
      </CardContent>
    </Card>
  );
}

const STATE_STYLE: Record<DueState, string> = {
  overdue: "text-destructive",
  today: "text-amber-700",
  upcoming: "text-muted-foreground",
  none: "text-muted-foreground",
};

/** What the shop owes one supplier, purchase by purchase, with each one's pay-by date. */
export function SupplierDuesCard({ supplierId }: { supplierId: string }) {
  const t = useTranslations("pharmacy.supplier");
  const f = useFormat();
  const dueText = useDueText();
  const report = useSupplierDues();
  const row = report?.rows.find((r) => r.supplierId === supplierId);
  if (!report) return null;
  return (
    <Card data-testid="supplier-dues">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarClock className="size-4 text-primary" aria-hidden />
          {t("dues")}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {!row || row.open.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noDues")}</p>
        ) : (
          <ul className="divide-y">
            {row.open.map((o) => (
              <li key={o.purchaseId}>
                <Link
                  href={`/purchases/view?id=${o.purchaseId}`}
                  className="flex items-center justify-between gap-3 py-2 text-sm hover:bg-muted/40"
                  data-testid="supplier-due-row"
                  data-state={o.state}
                >
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {t("purchase", { no: o.purchaseNo || "—" })}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {f.date(o.date)}
                    </span>
                  </span>
                  <span className="shrink-0 text-end">
                    <span className="block font-semibold">
                      {f.money(o.owed)}
                    </span>
                    <span className={cn("block text-xs", STATE_STYLE[o.state])}>
                      {o.dueDate
                        ? `${f.date(o.dueDate)} · ${dueText(o.days)}`
                        : t("noDueDate")}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Above the suppliers list: what is overdue and what falls due this week, and the suppliers it is
 * owed to (overdue first). Nothing when no purchase has a pay-by date that matters.
 */
export function SupplierDuesSummary() {
  const t = useTranslations("pharmacy.supplier");
  const f = useFormat();
  const dueText = useDueText();
  const report = useSupplierDues();
  if (!report || (report.overdue === 0 && report.dueSoon === 0)) return null;
  const urgent: SupplierDueRow[] = report.rows
    .filter(
      (r) => r.state === "overdue" || r.state === "today" || r.days !== null,
    )
    .slice(0, 5);
  return (
    <Card data-testid="supplier-dues-summary">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarClock className="size-4 text-primary" aria-hidden />
          {t("duesTitle")}
        </CardTitle>
        <div className="flex flex-wrap gap-2 text-sm">
          {report.overdue > 0 ? (
            <Badge variant="destructive">
              {t("overdueTotal", { value: f.money(report.overdue) })}
            </Badge>
          ) : null}
          {report.dueSoon > 0 ? (
            <Badge variant="secondary">
              {t("dueSoonTotal", { value: f.money(report.dueSoon) })}
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {urgent.map((r) => (
            <li key={r.supplierId}>
              <Link
                href={`/suppliers/view?id=${r.supplierId}`}
                className="flex items-center justify-between gap-3 py-1.5 text-sm hover:bg-muted/40"
                data-testid="supplier-due-summary-row"
              >
                <span className="min-w-0 truncate font-medium">{r.name}</span>
                <span className="shrink-0 text-end">
                  <span className="block font-semibold">
                    {f.money(r.balance)}
                  </span>
                  <span className={cn("block text-xs", STATE_STYLE[r.state])}>
                    {dueText(r.days)}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
