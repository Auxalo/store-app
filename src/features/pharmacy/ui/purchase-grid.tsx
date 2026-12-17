"use client";

import {
  AlertTriangle,
  ClipboardPaste,
  Copy,
  Info,
  PackagePlus,
  PackageSearch,
  Plus,
  ScanBarcode,
  Search,
  Trash2,
} from "lucide-react";
import { useTranslations } from "next-intl";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDebounceValue } from "usehooks-ts";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { MoneyField } from "@/components/pos/money-field";
import { QuickProductDialog } from "@/components/purchases/quick-product-dialog";
import { QtyField } from "@/components/shared/qty-field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useList, useProductLookup } from "@/data/hooks";
import type { Batch, Product } from "@/db/local/types";
import { useBatchesOf, useExpiryText, useShopToday } from "@/hooks/use-batches";
import { usePackQty, useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { batchIdFor, oldStockKey } from "@/lib/batches";
import { formatExpiry } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { levelsOf } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import { cn } from "@/lib/utils";
import {
  boxLevelOf,
  boxSizePatch,
  checkRow,
  type GridRow,
  lastBatch,
  newRow,
  openingLineOf,
  poolConversionsFor,
  purchaseLineOf,
  type RowCheck,
  stripLevelOf,
} from "../core/purchase-rows";
import { OpeningPasteDialog } from "./opening-paste";
import { CatalogResults } from "./pos-catalog";

export type GridMode = "purchase" | "opening";

/** What the grid hands the purchase screen: lines ready to send, and whether it may save. */
export interface GridDraft {
  rows: number;
  /** Rows with a problem that stops saving. */
  blocking: number;
  purchaseLines: Array<ReturnType<typeof purchaseLineOf>>;
  openingLines: Array<ReturnType<typeof openingLineOf>>;
  /** Pools turned into old-stock batches by the purchase with this id (plan N12). */
  poolToBatch: (purchaseId: string) => ReturnType<typeof poolConversionsFor>;
}

/**
 * The pharmacy purchase grid (plan §7.4), and its opening-stock mode (§7.5). Typed row by row in the
 * order the invoice reads: medicine → unit → qty → free → TP → discount % → expiry → batch no. →
 * MRP. Enter moves to the next field (after the last, back to the search for the next medicine);
 * Ctrl+D copies the batch and expiry of this medicine's last batch.
 */
export function PurchaseGrid({
  mode,
  onDraft,
}: {
  mode: GridMode;
  onDraft: (draft: GridDraft) => void;
}) {
  const t = useTranslations("pharmacy.purchase");
  const tp = useTranslations("purchases");
  const { role, storeId } = useProfile();
  const f = useFormat();
  const lookup = useProductLookup();
  const today = useShopToday();
  const [rows, setRows] = useState<GridRow[]>([]);
  const [query, setQuery] = useState("");
  const [deferred] = useDebounceValue(query.trim(), 200);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickText, setQuickText] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const canCreate = can(role, "product.create");

  const found = useList(
    "products",
    { q: deferred, active: "active" },
    { pageSize: 6, enabled: deferred !== "" },
  );
  const results: Product[] = deferred !== "" ? found.items : [];
  const nothingFound =
    deferred !== "" &&
    deferred === query.trim() &&
    found.status === "ready" &&
    found.items.length === 0;

  const productIds = useMemo(
    () =>
      [
        ...new Set(
          rows.filter((r) => r.product.trackBatch).map((r) => r.product.id),
        ),
      ].sort(),
    [rows],
  );
  const batches = useBatchesOf(productIds);
  const batchesOf = useCallback(
    (id: string): Batch[] => batches?.get(id) ?? [],
    [batches],
  );

  const checks = useMemo(
    () =>
      new Map<string, RowCheck>(
        rows.map((r) => [
          r.key,
          checkRow(r, mode, today, batchesOf(r.product.id)),
        ]),
      ),
    [rows, mode, today, batchesOf],
  );

  // The screen saves from what the grid says: lines ready to send and whether anything is wrong.
  useEffect(() => {
    const list = rows.map((r) => ({ r, c: checks.get(r.key) as RowCheck }));
    onDraft({
      rows: rows.length,
      blocking:
        list.filter(({ c }) => c.blocking).length +
        // Batches still loading: the old-stock rule and the batch checks need them.
        (productIds.length > 0 && !batches ? 1 : 0),
      purchaseLines: list.map(({ r, c }) => purchaseLineOf(storeId, r, c)),
      openingLines: list.map(({ r, c }) => openingLineOf(storeId, r, c)),
      poolToBatch: (purchaseId) =>
        poolConversionsFor(
          rows,
          (id) => batches?.get(id),
          (productId) =>
            batchIdFor(storeId, productId, oldStockKey(purchaseId)),
        ),
    });
  }, [rows, checks, storeId, batches, productIds, onDraft]);

  const update = (key: string, patch: Partial<GridRow>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const addProduct = (p: Product) => {
    const key = newId();
    setRows((rs) => [...rs, newRow(key, p, mode)]);
    setQuery("");
    // Straight on to the row's first field.
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(`[data-row="${key}"] [data-grid-field]`)
        ?.focus(),
    );
  };

  async function onSearchEnter() {
    const exact = await lookup(query).catch(() => null);
    const pick = exact ?? (results.length === 1 ? results[0] : undefined);
    if (pick) addProduct(pick);
  }

  /** Enter: the next field of the row; after its last, the search box (the next medicine). */
  const onFieldKey = (e: KeyboardEvent<HTMLElement>, row: GridRow) => {
    if (e.key === "d" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      copyLastBatch(row);
      return;
    }
    if (e.key !== "Enter") return;
    const box = (e.currentTarget as HTMLElement).closest("[data-row]");
    if (!box) return;
    e.preventDefault();
    const fields = [
      ...box.querySelectorAll<HTMLElement>("[data-grid-field]"),
    ].filter((el) => !(el as HTMLInputElement).disabled);
    const at = fields.indexOf(e.target as HTMLElement);
    const next = at >= 0 ? fields[at + 1] : undefined;
    if (next) next.focus();
    else searchRef.current?.focus();
  };

  /** Ctrl+D: the batch no. and expiry of this medicine's last batch (or the row above's). */
  const copyLastBatch = (row: GridRow) => {
    const above = [...rows]
      .slice(
        0,
        rows.findIndex((r) => r.key === row.key),
      )
      .reverse()
      .find((r) => r.product.id === row.product.id);
    if (above) {
      update(row.key, {
        batchNo: above.batchNo,
        expiryText: above.expiryText,
        noExpiry: above.noExpiry,
      });
      return;
    }
    const last = lastBatch(batchesOf(row.product.id));
    if (last)
      update(row.key, {
        batchNo: last.batchNo,
        expiryText: formatExpiry(last.expiry),
        noExpiry: last.expiry >= "9999-12-31",
      });
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border bg-card p-3 sm:p-4"
      aria-labelledby="pharmacy-items"
      data-testid="pharmacy-grid"
      data-mode={mode}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id="pharmacy-items"
          className="flex items-center gap-2 text-sm font-semibold"
        >
          <PackageSearch className="size-4 text-primary" aria-hidden />
          {mode === "opening" ? t("openingItems") : tp("itemsTitle")}
          {rows.length > 0 ? (
            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
              {f.integer(rows.length)}
            </span>
          ) : null}
        </h3>
        <div className="flex gap-2">
          {mode === "opening" && canCreate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setPasteOpen(true)}
              data-testid="opening-paste"
            >
              <ClipboardPaste aria-hidden />
              {t("paste")}
            </Button>
          ) : null}
          {canCreate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setQuickText("");
                setQuickOpen(true);
              }}
              data-testid="new-product"
            >
              <Plus aria-hidden />
              {t("newMedicine")}
            </Button>
          ) : null}
        </div>
      </div>
      <p className="flex items-start gap-2 rounded-lg bg-muted/60 p-2.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span>{mode === "opening" ? t("openingHint") : t("gridHint")}</span>
      </p>

      <ul className="flex flex-col gap-2" data-testid="purchase-lines">
        {rows.map((row) => (
          <GridRowView
            key={row.key}
            row={row}
            mode={mode}
            check={checks.get(row.key) as RowCheck}
            batches={batchesOf(row.product.id)}
            onChange={(patch) => update(row.key, patch)}
            onRemove={() =>
              setRows((rs) => rs.filter((r) => r.key !== row.key))
            }
            onKey={(e) => onFieldKey(e, row)}
            onCopy={() => copyLastBatch(row)}
          />
        ))}
      </ul>

      <div className="flex flex-col gap-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void onSearchEnter();
              }
            }}
            placeholder={t("searchMedicine")}
            aria-label={t("searchMedicine")}
            className="h-11 ps-9 pe-10"
            inputMode="search"
            autoComplete="off"
            data-testid="purchase-search"
          />
          <ScanBarcode
            className="pointer-events-none absolute end-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground/70"
            aria-hidden
          />
        </div>
        {results.length > 0 ? (
          <ul
            className="divide-y overflow-hidden rounded-lg border bg-background shadow-sm"
            data-testid="product-results"
          >
            {results.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => addProduct(p)}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-start hover:bg-muted"
                >
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {p.name}
                  </span>
                  <span className="shrink-0 text-xs text-primary">
                    {tp("tapToAdd")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {canCreate ? (
          <CatalogResults
            query={deferred}
            limit={6}
            onAdded={addProduct}
            testId="purchase-catalog"
          />
        ) : null}
        {/* After the catalog's matches: "add as new" makes a custom medicine (not in the list), the
            rarer case; a medicine from the list above comes with its generic, company and rules. */}
        {results.length === 0 && nothingFound ? (
          <div
            className="flex flex-col items-start gap-2 rounded-lg border border-dashed p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
            data-testid="product-not-found"
          >
            <span className="text-muted-foreground">
              {tp("noResults", { q: query.trim() })}
            </span>
            {canCreate ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setQuickText(query);
                  setQuickOpen(true);
                }}
                data-testid="add-as-new"
              >
                <PackagePlus aria-hidden />
                {tp("addAsNew")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <QuickProductDialog
        open={quickOpen}
        onOpenChange={setQuickOpen}
        initial={quickText}
        onCreated={addProduct}
        medicine
      />
      {mode === "opening" ? (
        <OpeningPasteDialog
          open={pasteOpen}
          onOpenChange={setPasteOpen}
          today={today}
          onRows={(added) => setRows((rs) => [...rs, ...added])}
        />
      ) : null}
    </section>
  );
}

function GridRowView({
  row,
  mode,
  check,
  batches,
  onChange,
  onRemove,
  onKey,
  onCopy,
}: {
  row: GridRow;
  mode: GridMode;
  check: RowCheck;
  batches: Batch[];
  onChange: (patch: Partial<GridRow>) => void;
  onRemove: () => void;
  onKey: (e: KeyboardEvent<HTMLElement>) => void;
  onCopy: () => void;
}) {
  const t = useTranslations("pharmacy.purchase");
  const tp = useTranslations("purchases");
  const tpos = useTranslations("pos");
  const { name: unitName } = useUnits();
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  const f = useFormat();
  const p = row.product;
  const tracked = !!p.trackBatch;
  const levels = levelsOf(p);
  const box = boxLevelOf(p);
  const strip = stripLevelOf(p);
  const onBox = !!box && (row.boxBase ? true : row.factor === box.base);
  const purchase = mode === "purchase";
  const last = lastBatch(batches);
  const field = {
    "data-grid-field": true,
    onKeyDown: onKey,
  } as const;
  const gross = lineTotal(row.unitCost ?? 0, row.qty);
  const base = (row.qty + (purchase ? row.freeQty : 0)) * row.factor;

  return (
    <li
      className={cn(
        "rounded-xl border bg-card p-2.5",
        check.blocking && "border-destructive/50",
      )}
      data-row={row.key}
      data-testid="purchase-line"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-sm font-medium">{p.name}</p>
        <span className="shrink-0 text-xs text-muted-foreground">
          {packQty(base, p)}
        </span>
        <button
          type="button"
          className="text-muted-foreground hover:text-destructive"
          aria-label={tpos("remove")}
          onClick={onRemove}
        >
          <Trash2 className="size-4" aria-hidden />
        </button>
      </div>

      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {/* Unit: the level the invoice counts in. */}
        <div className="col-span-2 flex flex-wrap items-center gap-1 sm:col-span-4">
          {levels.map((l) => (
            <button
              key={l.base}
              type="button"
              aria-pressed={
                l.unit === "box" && row.boxBase ? true : l.base === row.factor
              }
              onClick={() => {
                const cost = row.unitCost;
                const perBase =
                  cost !== null ? cost / Math.max(1, row.factor) : null;
                onChange({
                  factor: l.base,
                  boxBase: undefined,
                  unitCost:
                    perBase !== null ? Math.round(perBase * l.base) : null,
                });
              }}
              onKeyDown={onKey}
              data-grid-field={l.base === row.factor ? true : undefined}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-xs",
                (l.unit === "box" && row.boxBase) || l.base === row.factor
                  ? "border-primary bg-primary text-primary-foreground"
                  : "hover:bg-muted",
              )}
              data-testid="grid-level"
            >
              {unitName(l.unit)}
              {l.base > 1 ? ` (${f.integer(l.base)})` : ""}
            </button>
          ))}
          {onBox && box ? (
            <BoxSize
              row={row}
              boxBase={box.base}
              stripBase={strip?.base ?? null}
              onChange={onChange}
            />
          ) : null}
        </div>

        <Labelled label={purchase ? tp("qty") : t("counted")}>
          <QtyField
            {...field}
            aria-label={purchase ? tp("qty") : t("counted")}
            className="h-9 text-center"
            value={row.qty}
            unit={unitOfRow(row)}
            min={0}
            onValue={(q) => onChange({ qty: q })}
            data-testid="grid-qty"
          />
        </Labelled>
        {purchase ? (
          <Labelled label={t("free")}>
            <QtyField
              {...field}
              aria-label={t("free")}
              className="h-9 text-center"
              value={row.freeQty}
              unit={unitOfRow(row)}
              min={0}
              onValue={(q) => onChange({ freeQty: q })}
              data-testid="grid-free"
            />
          </Labelled>
        ) : null}
        <Labelled
          label={purchase ? t("tp") : t("costOptional")}
          problem={check.costMissing ? tp("costRequired") : undefined}
        >
          <MoneyField
            {...field}
            aria-label={purchase ? t("tp") : t("costOptional")}
            className="h-9 text-end"
            value={row.unitCost}
            onValue={(v) => onChange({ unitCost: v })}
            aria-invalid={check.costMissing}
            data-testid="grid-tp"
          />
        </Labelled>
        {purchase ? (
          <Labelled
            label={t("discountPct")}
            problem={check.discountBad ? t("discountBad") : undefined}
          >
            <Input
              {...field}
              aria-label={t("discountPct")}
              className="h-9 text-end"
              inputMode="decimal"
              value={row.discountPct}
              onChange={(e) => onChange({ discountPct: e.target.value })}
              aria-invalid={check.discountBad}
              data-testid="grid-discount"
            />
          </Labelled>
        ) : null}

        {tracked ? (
          <>
            <Labelled
              label={t("expiry")}
              problem={
                check.expiryIssue
                  ? t(`expiryIssue.${check.expiryIssue}`)
                  : undefined
              }
              note={
                check.shortExpiry && check.expiry
                  ? t("shortExpiry", { date: expiryText(check.expiry) })
                  : undefined
              }
            >
              <Input
                {...field}
                aria-label={t("expiry")}
                className={cn(
                  "h-9 font-mono",
                  check.shortExpiry && "border-amber-500",
                )}
                placeholder="MM/YY"
                value={row.noExpiry ? "" : row.expiryText}
                disabled={row.noExpiry}
                onChange={(e) =>
                  onChange({
                    expiryText: e.target.value,
                    expiryConfirmed: false,
                  })
                }
                aria-invalid={!!check.expiryIssue}
                data-testid="grid-expiry"
              />
              <label
                htmlFor={`no-expiry-${row.key}`}
                className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
              >
                <Checkbox
                  id={`no-expiry-${row.key}`}
                  checked={row.noExpiry}
                  onCheckedChange={(v) =>
                    onChange({ noExpiry: v === true, expiryConfirmed: false })
                  }
                  data-testid="grid-no-expiry"
                />
                {t("noExpiry")}
              </label>
            </Labelled>
            <Labelled label={t("batchNo")}>
              <div className="flex gap-1">
                <Input
                  {...field}
                  aria-label={t("batchNo")}
                  className="h-9 font-mono uppercase"
                  value={row.batchNo}
                  maxLength={40}
                  onChange={(e) =>
                    onChange({
                      batchNo: e.target.value.toUpperCase(),
                      expiryConfirmed: false,
                    })
                  }
                  data-testid="grid-batch"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-9 shrink-0"
                  onClick={onCopy}
                  title={t("copyBatch")}
                  aria-label={t("copyBatch")}
                  data-testid="grid-copy-batch"
                >
                  <Copy aria-hidden />
                </Button>
              </div>
            </Labelled>
            <Labelled label={t("mrp")}>
              <div className="flex gap-1">
                <MoneyField
                  {...field}
                  aria-label={t("mrp")}
                  className="h-9 min-w-0 text-end"
                  value={row.mrp}
                  onValue={(v) => onChange({ mrp: v, mrpConfirmed: false })}
                  aria-invalid={check.mrpFar}
                  data-testid="grid-mrp"
                />
                {levels.length > 1 ? (
                  <Select
                    value={String(row.mrpPer)}
                    onValueChange={(v) =>
                      onChange({ mrpPer: Number(v), mrpConfirmed: false })
                    }
                  >
                    <SelectTrigger
                      className="h-9 w-auto shrink-0 px-2 text-xs"
                      aria-label={t("mrpPer")}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {levels.map((l) => {
                        // This invoice's own box, when it differs from the product's.
                        const base =
                          l.unit === "box" && row.boxBase
                            ? row.boxBase
                            : l.base;
                        return (
                          <SelectItem key={l.base} value={String(base)}>
                            {t("perUnit", { unit: unitName(l.unit) })}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                ) : null}
              </div>
            </Labelled>
          </>
        ) : null}
      </div>

      {check.mismatch ? (
        <Question
          testId="expiry-mismatch"
          text={t("expiryMismatch", {
            batch: check.mismatch.batchNo,
            date: expiryText(check.mismatch.expiry),
          })}
          yes={t("useRecorded", { date: expiryText(check.mismatch.expiry) })}
          onYes={() =>
            onChange({
              expiryText: formatExpiry(check.mismatch?.expiry ?? ""),
              noExpiry: (check.mismatch?.expiry ?? "") >= "9999-12-31",
            })
          }
          no={t("keepMine")}
          onNo={() => onChange({ expiryConfirmed: true })}
        />
      ) : null}
      {check.mrpFar && last?.mrp ? (
        <Question
          testId="mrp-far"
          text={t("mrpFar", {
            value: f.money(last.mrp),
            unit: unitName(
              levels.find((l) => l.base === (last.mrpPer ?? 1))?.unit ?? p.unit,
            ),
          })}
          yes={t("mrpConfirm")}
          onYes={() => onChange({ mrpConfirmed: true })}
        />
      ) : null}
      {check.expiryIssue === "expired" ? (
        <p className="mt-1 text-xs text-destructive">{t("expiredHint")}</p>
      ) : null}
      {purchase && gross > 0 ? (
        <p className="mt-1 text-end text-sm font-semibold">
          {f.money(gross - check.discount)}
        </p>
      ) : null}
      {tracked && batches.length > 0 && !row.batchNo && !row.expiryText ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("lastBatchHint", {
            batch: last?.batchNo || "—",
            date: last ? expiryText(last.expiry) : "",
          })}
        </p>
      ) : null}
    </li>
  );
}

/** The unit a row's quantity box counts in (its level). */
function unitOfRow(row: GridRow) {
  if (row.boxBase) return "box" as const;
  return (
    levelsOf(row.product).find((l) => l.base === row.factor)?.unit ??
    row.product.unit
  );
}

/**
 * The box on this invoice: usually the product's own box; when the company changed it ("এই চালানে
 * বক্স = ৫১×১০?") the batch remembers its own box size. A different strip is another product.
 */
function BoxSize({
  row,
  boxBase,
  stripBase,
  onChange,
}: {
  row: GridRow;
  boxBase: number;
  stripBase: number | null;
  onChange: (patch: Partial<GridRow>) => void;
}) {
  const t = useTranslations("pharmacy.purchase");
  const f = useFormat();
  const [editing, setEditing] = useState(false);
  const size = row.boxBase ?? boxBase;
  const strips = stripBase && size % stripBase === 0 ? size / stripBase : null;
  if (!editing)
    return (
      <button
        type="button"
        className={cn(
          "ms-1 text-xs underline-offset-4 hover:underline",
          row.boxBase ? "font-medium text-amber-700" : "text-muted-foreground",
        )}
        onClick={() => setEditing(true)}
        data-testid="box-size"
      >
        {strips && stripBase
          ? t("boxOf", { strips: f.integer(strips), per: f.integer(stripBase) })
          : t("boxOfBase", { n: f.integer(size) })}
      </button>
    );
  return (
    <span className="ms-1 inline-flex flex-wrap items-center gap-1 text-xs">
      {t("boxSize")}
      <Input
        autoFocus
        className="h-7 w-20 text-center"
        inputMode="numeric"
        defaultValue={String(size)}
        onBlur={(e) => {
          setEditing(false);
          const n = Number(e.target.value.replace(/\D/g, ""));
          if (!Number.isInteger(n) || n < 2) return;
          onChange(boxSizePatch(row, n, boxBase));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        data-testid="box-size-input"
      />
      {stripBase && size % stripBase !== 0 ? (
        <span className="text-amber-700">{t("stripDiffers")}</span>
      ) : null}
    </span>
  );
}

function Labelled({
  label,
  problem,
  note,
  children,
}: {
  label: string;
  problem?: string;
  note?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      <span>{label}</span>
      {children}
      {problem ? (
        <span className="text-destructive" role="alert">
          {problem}
        </span>
      ) : note ? (
        <span className="text-amber-700">{note}</span>
      ) : null}
    </div>
  );
}

function Question({
  text,
  yes,
  onYes,
  no,
  onNo,
  testId,
}: {
  text: string;
  yes: string;
  onYes: () => void;
  no?: string;
  onNo?: () => void;
  testId: string;
}) {
  return (
    <div
      className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs"
      data-testid={testId}
    >
      <AlertTriangle className="size-4 shrink-0 text-amber-600" aria-hidden />
      <span className="min-w-0 flex-1">{text}</span>
      <Button type="button" size="sm" variant="outline" onClick={onYes}>
        {yes}
      </Button>
      {no && onNo ? (
        <Button type="button" size="sm" variant="ghost" onClick={onNo}>
          {no}
        </Button>
      ) : null}
    </div>
  );
}
