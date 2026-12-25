"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { FileDown, Printer } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDebounceValue } from "usehooks-ts";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import {
  RangePicker,
  type RangeState,
  rangeOf,
} from "@/components/reports/range-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useList } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import type { Product } from "@/db/local/types";
import { loadProductsOf } from "@/hooks/use-batches";
import { usePharmacyProfile } from "@/hooks/use-pharmacy";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { formatExpiry } from "@/lib/expiry";
import { download, toCsv } from "@/lib/export";
import { printElementA4InWindow } from "@/lib/print/print-window";
import { cn } from "@/lib/utils";
import {
  type ProfitGroup,
  type ProfitReport,
  profitGroupLabel,
  type RegisterKind,
  type RegisterReport,
  registerCsvRows,
} from "@/reports/registers";
import { useInspection, useLosses } from "@/reports/use-company-returns";
import { useTurnoverVsVat } from "@/reports/use-pharmacy-info";
import { useProfitReport, useRegister } from "@/reports/use-registers";
import { usePreferences } from "@/stores/preferences";
import { getCatalogDb } from "../catalog/db";
import {
  exportInspection,
  exportLosses,
  InspectionTable,
  LossTable,
  useLossReason,
} from "./loss-tables";
import { exportTurnover, TurnoverTable } from "./turnover-table";

/**
 * The pharmacy registers (plan §10, §11): antibiotic, dispensing (Rx), controlled (per product,
 * every movement with a running balance) and purchase, plus profit by company / product for those
 * who may see profit. Each prints on A4 and exports as CSV. From this device (offline mode) or the
 * server (online mode), the same rows either way.
 */

type Tab = RegisterKind | "profit" | "losses" | "inspection" | "turnover";

/** The longest period a register (2 years) and the profit report (1 year) cover. */
const MAX_DAYS: Record<Tab, number> = {
  antibiotic: 731,
  dispensing: 731,
  controlled: 731,
  purchase: 731,
  profit: 366,
  losses: 731,
  // Today's list: it has no period.
  inspection: Number.POSITIVE_INFINITY,
  // The last 12 months.
  turnover: Number.POSITIVE_INFINITY,
};

const daysBetween = (from: string, to: string) =>
  Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000,
  ) + 1;

/** The people of this shop by user id (the registers keep ids; the screen shows names). */
function usePeople(): (id: string) => string {
  const users = useLiveQuery(() => getLocalDb().localUsers.toArray(), []);
  const byId = useMemo(
    () => new Map((users ?? []).map((u) => [u.userId, u.name])),
    [users],
  );
  return useCallback((id: string) => byId.get(id) ?? (id ? "—" : ""), [byId]);
}

/** The catalog's companies (names for the purchase register and profit by company). */
function useCompanyNames(): (id: string) => string {
  const [names, setNames] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let cancelled = false;
    getCatalogDb()
      .companies.toArray()
      .then((rows) => {
        if (!cancelled) setNames(new Map(rows.map((c) => [c.id, c.name])));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return useCallback((id: string) => names.get(id) ?? "", [names]);
}

export function RegistersScreen() {
  const t = useTranslations("pharmacy.registers");
  const f = useFormat();
  const { role, storeName } = useProfile();
  const pharmacyProfile = usePharmacyProfile();
  const timeZone = usePreferences((s) => s.timeZone);
  const [tab, setTab] = useState<Tab>("antibiotic");
  const [range, setRange] = useState<RangeState>({
    preset: "thisMonth",
    custom: { from: "", to: "" },
  });
  const [productId, setProductId] = useState<string | null>(null);
  // The controlled register's medicine, for its printout and file name.
  const [product, setProduct] = useState<Product | null>(null);
  const [profitBy, setProfitBy] = useState<ProfitGroup>("company");
  const mayProfit = can(role, "profit.view");
  const days = rangeOf(range, timeZone);
  const valid =
    !!days.from &&
    !!days.to &&
    daysBetween(days.from, days.to) <= MAX_DAYS[tab];
  const printRef = useRef<HTMLDivElement>(null);
  const people = usePeople();
  const companyName = useCompanyNames();

  // Two tabs have no period to choose.
  const undated = tab === "inspection" || tab === "turnover";
  const own = tab === "profit" || tab === "losses" || undated;
  const params =
    !own && valid
      ? {
          kind: tab,
          from: days.from,
          to: days.to,
          ...(tab === "controlled" && productId ? { productId } : {}),
        }
      : null;
  const register = useRegister(
    params && (tab !== "controlled" || productId) ? params : null,
    { companyName },
  );
  const profit = useProfitReport(
    tab === "profit" && valid && mayProfit
      ? { by: profitBy, from: days.from, to: days.to }
      : null,
  );
  const groupName = useProfitGroupName(profit, companyName);
  const losses = useLosses(valid ? days : null, tab === "losses");
  const inspection = useInspection(tab === "inspection");
  const turnover = useTurnoverVsVat(tab === "turnover");
  const lossReason = useLossReason();
  const tl = useTranslations("pharmacy.losses");
  const tb = useTranslations("pharmacy.batches");
  const tt = useTranslations("pharmacy.turnover");
  // What the open tab shows, and whether it has rows to export.
  const shown =
    tab === "profit"
      ? profit
      : tab === "losses"
        ? losses
        : tab === "inspection"
          ? inspection
          : tab === "turnover"
            ? turnover
            : register;

  const tabs: Tab[] = [
    "antibiotic",
    "dispensing",
    "controlled",
    "purchase",
    "losses",
    "inspection",
    "turnover",
    ...(mayProfit ? (["profit"] as const) : []),
  ];

  function exportCsv() {
    if (!register) return;
    const rows = registerCsvRows(register, {
      hiddenPatient: t("patientHidden"),
    }).map((r) =>
      "seller" in r
        ? { ...r, seller: people(String(r.seller)) }
        : "by" in r
          ? { ...r, by: people(String(r.by)) }
          : r,
    );
    if (rows.length === 0) return;
    const keys = Object.keys(rows[0]);
    const headers = keys.map((k) => t(`csv.${k}` as never));
    const named = rows.map((r) =>
      Object.fromEntries(keys.map((k, i) => [headers[i], r[k]])),
    );
    // The controlled register is one medicine's: its name is in the file's.
    const of =
      register.kind === "controlled" && product
        ? `-${product.name.replace(/[\\/:*?"<>|\s]+/g, "_")}`
        : "";
    download(
      `${register.kind}-register${of}-${days.from}_${days.to}.csv`,
      toCsv(named, headers),
      "text/csv",
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-3">
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>
      <div className="no-scrollbar overflow-x-auto">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            {tabs.map((k) => (
              <TabsTrigger key={k} value={k} data-testid={`register-tab-${k}`}>
                {t(`tab.${k}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {undated ? null : <RangePicker value={range} onChange={setRange} />}
      {valid || undated ? null : (
        <p className="text-sm text-destructive" role="alert">
          {t("tooLong", { days: f.integer(MAX_DAYS[tab]) })}
        </p>
      )}
      {tab === "controlled" ? (
        <ProductChooser
          value={productId}
          onChange={setProductId}
          chosen={product}
          onChosen={setProduct}
        />
      ) : null}
      {tab === "profit" ? (
        <Tabs
          value={profitBy}
          onValueChange={(v) => setProfitBy(v as ProfitGroup)}
        >
          <TabsList>
            <TabsTrigger value="company">{t("byCompany")}</TabsTrigger>
            <TabsTrigger value="product">{t("byProduct")}</TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={!shown}
          onClick={() =>
            printRef.current &&
            printElementA4InWindow(printRef.current, { landscape: true })
          }
          data-testid="register-print"
        >
          <Printer aria-hidden />
          {t("printA4")}
        </Button>
        {tab === "profit" ? (
          <Button
            variant="outline"
            size="sm"
            disabled={!profit || profit.rows.length === 0}
            onClick={() =>
              profit &&
              exportProfit(profit, (k) => t(k as never), days, groupName)
            }
            data-testid="register-csv"
          >
            <FileDown aria-hidden />
            {t("csvExport")}
          </Button>
        ) : tab === "losses" || undated ? (
          <Button
            variant="outline"
            size="sm"
            disabled={!shown || shown.rows.length === 0}
            onClick={() => {
              const say = (k: string) => tl(k as never);
              if (tab === "losses" && losses)
                exportLosses(losses, days, say, lossReason, people);
              if (tab === "inspection" && inspection)
                exportInspection(inspection, say, (k) => tb(k as never));
              if (tab === "turnover" && turnover)
                exportTurnover(turnover, (k) => tt(k as never));
            }}
            data-testid="register-csv"
          >
            <FileDown aria-hidden />
            {t("csvExport")}
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={!register || register.rows.length === 0}
            onClick={exportCsv}
            data-testid="register-csv"
          >
            <FileDown aria-hidden />
            {t("csvExport")}
          </Button>
        )}
      </div>

      <div ref={printRef} className="flex flex-col gap-2">
        {/* On paper: whose register it is (the shop, its drug licence no. as written), which
            one, the medicine of a controlled register and the period. */}
        <div className="hidden print:block" data-testid="register-print-header">
          <p className="text-base font-bold">{storeName}</p>
          {pharmacyProfile.drugLicenceNo.trim() ? (
            <p className="text-sm">
              {t("printLicence", { no: pharmacyProfile.drugLicenceNo.trim() })}
            </p>
          ) : null}
          <p className="text-base font-bold">{t(`tab.${tab}`)}</p>
          {tab === "controlled" && product ? (
            <p className="text-sm font-medium">
              {t("printProduct", { name: product.name })}
            </p>
          ) : null}
          {!undated && days.from && days.to ? (
            <p className="text-sm">
              {f.date(`${days.from}T12:00:00Z`)} —{" "}
              {f.date(`${days.to}T12:00:00Z`)}
            </p>
          ) : null}
        </div>
        {tab === "profit" ? (
          valid && mayProfit ? (
            <ProfitTable report={profit} groupName={groupName} />
          ) : null
        ) : tab === "inspection" ? (
          <InspectionTable report={inspection} />
        ) : tab === "turnover" ? (
          <TurnoverTable report={turnover} />
        ) : tab === "losses" ? (
          valid ? (
            <LossTable report={losses} people={people} />
          ) : null
        ) : tab === "controlled" && !productId ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {t("chooseProduct")}
          </p>
        ) : valid ? (
          <RegisterTable report={register} people={people} />
        ) : null}
      </div>
    </div>
  );
}

function exportProfit(
  report: ProfitReport,
  t: (key: string) => string,
  days: { from: string; to: string },
  groupName: (key: string) => string,
) {
  const headers = [
    t("col.group"),
    t("col.qty"),
    t("col.gross"),
    t("col.discount"),
    t("col.revenue"),
    t("col.cost"),
    t("col.profit"),
    t("col.margin"),
  ];
  const rows = report.rows.map((r) =>
    Object.fromEntries(
      [
        groupName(r.key),
        r.qtyBase / 1000,
        r.gross / 100,
        r.discount / 100,
        r.revenue / 100,
        r.cost / 100,
        r.profit / 100,
        r.marginBp === null ? "" : r.marginBp / 100,
      ].map((v, i) => [headers[i], v]),
    ),
  );
  download(
    `profit-${report.by}-${days.from}_${days.to}.csv`,
    toCsv(rows, headers),
    "text/csv",
  );
}

/** Picks the product the controlled register is for (search the shop's products). */
function ProductChooser({
  value,
  onChange,
  chosen,
  onChosen: setChosen,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  /** The chosen medicine (kept by the screen, for the printout). */
  chosen: Product | null;
  onChosen: (product: Product | null) => void;
}) {
  const t = useTranslations("pharmacy.registers");
  const mode = useDataMode() === "online" ? "online" : "offline";
  const [query, setQuery] = useState("");
  const [q] = useDebounceValue(query.trim(), 200);
  const list = useList(
    "products",
    { q, active: "all", sort: "name" },
    { pageSize: 12, enabled: q !== "" && !value },
  );
  useEffect(() => {
    if (!value) {
      setChosen(null);
      return;
    }
    if (chosen?.id === value) return;
    let cancelled = false;
    loadProductsOf([value], mode)
      .then((m) => !cancelled && setChosen(m.get(value) ?? null))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [value, mode, chosen?.id, setChosen]);

  if (value)
    return (
      <div className="flex items-center gap-2 text-sm">
        <span className="font-medium" data-testid="register-product">
          {chosen?.name ?? "…"}
        </span>
        <Button variant="ghost" size="sm" onClick={() => onChange(null)}>
          {t("changeProduct")}
        </Button>
      </div>
    );
  const items = (list.items as Product[]) ?? [];
  return (
    <div className="flex flex-col gap-1">
      <Input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("findProduct")}
        className="max-w-sm"
        data-testid="register-product-search"
      />
      {q !== "" && items.length > 0 ? (
        <ul className="flex max-w-sm flex-col rounded-lg border">
          {items.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="w-full px-2 py-1.5 text-start text-sm hover:bg-muted"
                onClick={() => {
                  setChosen(p);
                  onChange(p.id);
                  setQuery("");
                }}
              >
                {p.name}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Table({
  head,
  children,
  empty,
}: {
  head: string[];
  children: React.ReactNode;
  empty: boolean;
}) {
  const t = useTranslations("pharmacy.registers");
  if (empty)
    return (
      <p
        className="py-6 text-center text-sm text-muted-foreground"
        data-testid="register-empty"
      >
        {t("empty")}
      </p>
    );
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm" data-testid="register-table">
        <thead className="bg-muted/50 text-xs text-muted-foreground">
          <tr>
            {head.map((h) => (
              <th key={h} className="whitespace-nowrap px-2 py-1.5 text-start">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const cell = "px-2 py-1 align-top";

/** A patient's name, or a note that this device does not hold it (instead of a blank). */
function PatientCell({ name, hidden }: { name: string; hidden: boolean }) {
  const t = useTranslations("pharmacy.registers");
  if (name || !hidden) return <>{name}</>;
  return (
    <span
      className="text-xs italic text-muted-foreground"
      data-testid="register-patient-hidden"
    >
      {t("patientHidden")}
    </span>
  );
}

function RegisterTable({
  report,
  people,
}: {
  report: RegisterReport | undefined;
  people: (id: string) => string;
}) {
  const t = useTranslations("pharmacy.registers");
  const tk = useTranslations("pharmacy.rx.kind");
  const f = useFormat();
  const { name: unitName } = useUnits();
  if (!report)
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  const struck = (on: boolean) => cn(on && "line-through opacity-60");
  switch (report.kind) {
    case "antibiotic":
      return (
        <Table
          empty={report.rows.length === 0}
          head={[
            t("col.serial"),
            t("col.date"),
            t("col.invoice"),
            t("col.patient"),
            t("col.doctor"),
            t("col.medicine"),
            t("col.batch"),
            t("col.qty"),
            t("col.seller"),
          ]}
        >
          {report.rows.map((r) => (
            <tr
              key={`${r.saleId}:${r.itemIndex}`}
              className={cn("border-t", struck(r.voided))}
            >
              <td className={cell}>{f.integer(r.serial)}</td>
              <td className={cell}>{f.dateTime(r.date)}</td>
              <td className={cell}>{r.invoiceNo}</td>
              <td className={cell}>
                <PatientCell name={r.patient} hidden={r.patientHidden} />
              </td>
              <td className={cell}>
                {r.doctor}
                {r.doctorRegNo ? (
                  <span className="block text-xs text-muted-foreground">
                    {r.doctorRegNo}
                  </span>
                ) : null}
              </td>
              <td className={cell}>
                {r.medicine}
                {r.generic ? (
                  <span className="block text-xs text-muted-foreground">
                    {r.generic}
                  </span>
                ) : null}
              </td>
              <td className={cn(cell, "font-mono text-xs")}>
                {r.batchNos.join(", ")}
              </td>
              <td className={cn(cell, "whitespace-nowrap")}>
                {f.qty(r.qty)} {unitName(r.unit)}
              </td>
              <td className={cell}>{people(r.seller)}</td>
            </tr>
          ))}
        </Table>
      );
    case "dispensing":
      return (
        <Table
          empty={report.rows.length === 0}
          head={[
            t("col.serial"),
            t("col.date"),
            t("col.invoice"),
            t("col.kinds"),
            t("col.patient"),
            t("col.doctor"),
            t("col.rx"),
            t("col.medicines"),
            t("col.seller"),
          ]}
        >
          {report.rows.map((r) => (
            <tr key={r.saleId} className={cn("border-t", struck(r.voided))}>
              <td className={cell}>{f.integer(r.serial)}</td>
              <td className={cell}>{f.dateTime(r.date)}</td>
              <td className={cell}>{r.invoiceNo}</td>
              <td className={cell}>{r.kinds.map((k) => tk(k)).join(", ")}</td>
              <td className={cell}>
                <PatientCell name={r.patient} hidden={r.patientHidden} />
                {r.patientAge !== null ? ` (${f.integer(r.patientAge)})` : ""}
                {r.patientPhone ? (
                  <span className="block text-xs text-muted-foreground">
                    {r.patientPhone}
                  </span>
                ) : null}
              </td>
              <td className={cell}>
                {r.doctor}
                {r.doctorRegNo ? (
                  <span className="block text-xs text-muted-foreground">
                    {r.doctorRegNo}
                  </span>
                ) : null}
              </td>
              <td className={cell}>
                {[r.rxRef, r.rxDate ? f.date(`${r.rxDate}T12:00:00Z`) : ""]
                  .filter(Boolean)
                  .join(" · ")}
                {r.noRxReason ? (
                  <span className="block text-xs text-amber-700">
                    {t("noRx")}: {r.noRxReason}
                  </span>
                ) : null}
                {r.repeat ? (
                  <span className="block text-xs">{t("repeat")}</span>
                ) : null}
                {r.flags.length > 0 ? (
                  <span className="block text-xs text-destructive">
                    {r.flags
                      .map((fl) =>
                        t.has(`flag.${fl}` as never)
                          ? t(`flag.${fl}` as never)
                          : fl,
                      )
                      .join(", ")}
                  </span>
                ) : null}
              </td>
              <td className={cell}>
                {r.medicines
                  .map((m) => `${m.name} × ${f.qty(m.qtyBase)}`)
                  .join("; ")}
              </td>
              <td className={cell}>{people(r.seller)}</td>
            </tr>
          ))}
        </Table>
      );
    case "controlled":
      return (
        <div className="flex flex-col gap-1">
          <p className="text-sm text-muted-foreground">
            {t("openingBalance", { qty: f.qty(report.openingBalance) })}
          </p>
          <Table
            empty={report.rows.length === 0}
            head={[
              t("col.serial"),
              t("col.date"),
              t("col.kind"),
              t("col.ref"),
              t("col.batch"),
              t("col.in"),
              t("col.out"),
              t("col.balance"),
              t("col.by"),
            ]}
          >
            {report.rows.map((r) => (
              <tr key={r.id} className={cn("border-t", struck(r.struck))}>
                <td className={cell}>{f.integer(r.serial)}</td>
                <td className={cell}>{f.dateTime(r.date)}</td>
                <td className={cell}>
                  {t(`movement.${r.kind}`)}
                  {r.reason ? (
                    <span className="block text-xs text-muted-foreground">
                      {r.reason}
                    </span>
                  ) : null}
                </td>
                <td className={cell}>{r.refNo}</td>
                <td className={cn(cell, "font-mono text-xs")}>{r.batchNo}</td>
                <td className={cn(cell, "text-end tabular-nums")}>
                  {r.qtyIn ? f.qty(r.qtyIn) : ""}
                </td>
                <td className={cn(cell, "text-end tabular-nums")}>
                  {r.qtyOut ? f.qty(r.qtyOut) : ""}
                </td>
                <td className={cn(cell, "text-end font-medium tabular-nums")}>
                  {f.qty(r.balance)}
                </td>
                <td className={cell}>{people(r.by)}</td>
              </tr>
            ))}
          </Table>
        </div>
      );
    case "purchase":
      return (
        <Table
          empty={report.rows.length === 0}
          head={[
            t("col.serial"),
            t("col.date"),
            t("col.supplier"),
            t("col.invoice"),
            t("col.product"),
            t("col.manufacturer"),
            t("col.batch"),
            t("col.expiry"),
            t("col.qty"),
            t("col.tp"),
            t("col.mrp"),
          ]}
        >
          {report.rows.map((r) => (
            <tr
              key={`${r.purchaseId}:${r.itemIndex}`}
              className={cn("border-t", struck(r.voided))}
            >
              <td className={cell}>{f.integer(r.serial)}</td>
              <td className={cell}>
                {f.date(`${r.date.slice(0, 10)}T12:00:00Z`)}
              </td>
              <td className={cell}>{r.supplier}</td>
              <td className={cell}>{r.invoiceRef || r.purchaseNo}</td>
              <td className={cell}>{r.product}</td>
              <td className={cell}>{r.manufacturer}</td>
              <td className={cn(cell, "font-mono text-xs")}>{r.batchNo}</td>
              <td className={cell}>{r.expiry ? formatExpiry(r.expiry) : ""}</td>
              <td className={cn(cell, "whitespace-nowrap")}>
                {f.qty(r.qty)} {unitName(r.unit)}
                {r.freeQty > 0 ? ` + ${f.qty(r.freeQty)}` : ""}
              </td>
              <td className={cn(cell, "text-end")}>{f.money(r.tp)}</td>
              <td className={cn(cell, "text-end")}>
                {r.mrp > 0 ? f.money(r.mrp) : ""}
              </td>
            </tr>
          ))}
        </Table>
      );
  }
}

/**
 * The name a profit row's group shows (and exports) as: a product's name, a catalog company's name,
 * the company text typed on the medicine (`t:` keys), or "কোম্পানি নেই".
 */
function useProfitGroupName(
  report: ProfitReport | undefined,
  companyName: (id: string) => string,
): (key: string) => string {
  const t = useTranslations("pharmacy.registers");
  const mode = useDataMode() === "online" ? "online" : "offline";
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const productKeys =
    report?.by === "product" ? report.rows.map((r) => r.key).join(",") : "";
  useEffect(() => {
    if (!productKeys) return;
    let cancelled = false;
    loadProductsOf(productKeys.split(","), mode)
      .then((m) => {
        if (!cancelled)
          setNames(new Map([...m.values()].map((p) => [p.id, p.name])));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [productKeys, mode]);
  const by = report?.by;
  return useCallback(
    (key: string) =>
      profitGroupLabel(key, by ?? "company", {
        productName: (id) => names.get(id),
        companyName,
        noCompany: t("noCompany"),
      }),
    [by, names, companyName, t],
  );
}

function ProfitTable({
  report,
  groupName,
}: {
  report: ProfitReport | undefined;
  groupName: (key: string) => string;
}) {
  const t = useTranslations("pharmacy.registers");
  const f = useFormat();
  if (!report) return <Skeleton className="h-24 w-full" aria-busy="true" />;
  const margin = (bp: number | null) =>
    bp === null ? "—" : `${f.number(bp / 100)}%`;
  return (
    <Table
      empty={report.rows.length === 0}
      head={[
        report.by === "product" ? t("col.product") : t("col.company"),
        t("col.revenue"),
        t("col.discount"),
        t("col.cost"),
        t("col.profit"),
        t("col.margin"),
      ]}
    >
      {report.rows.map((r) => (
        <tr key={r.key} className="border-t" data-testid="profit-row">
          <td className={cell}>{groupName(r.key)}</td>
          <td className={cn(cell, "text-end")}>{f.money(r.revenue)}</td>
          <td className={cn(cell, "text-end")}>{f.money(r.discount)}</td>
          <td className={cn(cell, "text-end")}>{f.money(r.cost)}</td>
          <td
            className={cn(
              cell,
              "text-end font-medium",
              r.profit < 0 && "text-destructive",
            )}
          >
            {f.money(r.profit)}
          </td>
          <td className={cn(cell, "text-end")}>{margin(r.marginBp)}</td>
        </tr>
      ))}
      <tr className="border-t bg-muted/40 font-semibold">
        <td className={cell}>{t("total")}</td>
        <td className={cn(cell, "text-end")}>
          {f.money(report.total.revenue)}
        </td>
        <td className={cn(cell, "text-end")}>
          {f.money(report.total.discount)}
        </td>
        <td className={cn(cell, "text-end")}>{f.money(report.total.cost)}</td>
        <td className={cn(cell, "text-end")}>{f.money(report.total.profit)}</td>
        <td className={cn(cell, "text-end")}>
          {margin(report.total.marginBp)}
        </td>
      </tr>
    </Table>
  );
}
