"use client";

import { ClipboardPaste, Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useCommand } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import { fetchPage } from "@/data/online";
import { parseListParams } from "@/data/spec";
import { getLocalDb } from "@/db/local/db";
import type { Product } from "@/db/local/types";
import { useFormat } from "@/i18n/use-format";
import { formatExpiry, NO_EXPIRY, parseExpiry } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { derivedSellingPrice, type PackLevel } from "@/lib/packs";
import { normalizeSearch } from "@/lib/search";
import {
  checkOpeningRows,
  MAX_SETUP_ROWS,
  OPENING_COLUMNS,
  type OpeningValue,
  openingRowsFromPaste,
  templateText,
} from "@/setup/rows";
import {
  type GridRow,
  openingPackOf,
  type RowProduct,
} from "../core/purchase-rows";

/** Every live product of the shop, by normalised name (setup-sized: a few pages at most). */
async function productsByName(
  mode: "online" | "offline",
): Promise<Map<string, Product>> {
  let list: Product[];
  if (mode === "offline")
    list = await getLocalDb()
      .products.filter((p) => !p.deletedAt)
      .toArray();
  else {
    list = [];
    const params = parseListParams("products", { active: "all" });
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const result = await fetchPage("products", params, cursor, 200);
      list.push(...(result.items as unknown as Product[]));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
  }
  return new Map(list.map((p) => [normalizeSearch(p.name), p]));
}

const packsOf = (v: OpeningValue): PackLevel[] => [
  ...(v.strip ? [{ unit: "strip" as const, base: v.strip }] : []),
  ...(v.box ? [{ unit: "box" as const, base: v.box }] : []),
];

/** One grid row (counted in tablets) from a checked pasted row. */
function rowOf(product: RowProduct, v: OpeningValue): GridRow {
  return {
    key: newId(),
    product,
    factor: 1,
    qty: v.qty,
    freeQty: 0,
    unitCost: v.cost > 0 ? Math.max(1, Math.round(v.cost / v.mrpPer)) : null,
    discountPct: "",
    expiryText: v.expiry >= NO_EXPIRY ? "" : formatExpiry(v.expiry),
    noExpiry: v.expiry >= NO_EXPIRY,
    batchNo: v.batchNo,
    mrp: v.mrp,
    mrpPer: v.mrpPer,
  };
}

/**
 * Opening stock pasted from Excel (plan §7.5): one row per batch, matched to the shop's medicines
 * by name; a medicine the shop does not have yet is added (counted in tablets, kept in batches).
 * The rows land in the grid to be checked before saving.
 */
export function OpeningPasteDialog({
  open,
  onOpenChange,
  today,
  onRows,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  today: string;
  onRows: (rows: GridRow[]) => void;
}) {
  const t = useTranslations("pharmacy.paste");
  const f = useFormat();
  const mode = useDataMode();
  const run = useCommand();
  const refusal = useRefusalText();
  const [text, setText] = useState("");
  const [known, setKnown] = useState<Map<string, Product> | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setText("");
    setKnown(null);
    let live = true;
    productsByName(mode === "online" ? "online" : "offline")
      .then((m) => live && setKnown(m))
      .catch(() => live && setKnown(new Map()));
    return () => {
      live = false;
    };
  }, [open, mode]);

  const checked = useMemo(() => {
    const rows = openingRowsFromPaste(text);
    return checkOpeningRows(rows, {
      today,
      parseExpiry: (input) => {
        const r = parseExpiry(input, { kind: "expiry", today });
        return typeof r === "string" ? r : null;
      },
    }).map((row) => {
      const v = row.value;
      if (!v) return row;
      const product = known?.get(normalizeSearch(v.name));
      // A medicine to add needs a cost (its purchase price).
      if (!product && !(v.cost > 0))
        return {
          issues: { ...row.issues, cost: "required" as const },
          value: undefined,
        };
      // A medicine the shop has: the MRP and cost are per its own strip (or box).
      const pack = openingPackOf(product, v);
      if ("problem" in pack)
        return {
          issues: { ...row.issues, [pack.problem]: "packMismatch" as const },
          value: undefined,
        };
      return { ...row, value: { ...v, mrpPer: pack.mrpPer } };
    });
  }, [text, today, known]);
  const good = checked.filter((r) => r.value);
  const bad = checked.map((r, i) => ({ r, i })).filter(({ r }) => !r.value);
  const toCreate = new Set(
    good
      .map((r) => normalizeSearch((r.value as OpeningValue).name))
      .filter((k) => !known?.has(k)),
  );
  // Medicines the shop has that do not keep batches yet: they start to (their stock stays as it
  // is, without a batch), so the batch and expiry pasted for them are not lost.
  const toTrack = new Set(
    good
      .map((r) => known?.get(normalizeSearch((r.value as OpeningValue).name)))
      .filter((p): p is Product => !!p && !p.trackBatch)
      .map((p) => p.id),
  );
  const columnTitle = (key: string) => t(`columns.${key}` as never);

  async function add() {
    if (!known || good.length === 0) return;
    setSaving(true);
    const created = new Map<string, RowProduct>();
    const turnedOn = new Map<string, RowProduct>();
    const rows: GridRow[] = [];
    try {
      for (const { value } of good) {
        const v = value as OpeningValue;
        const key = normalizeSearch(v.name);
        let product: RowProduct | undefined =
          created.get(key) ?? turnedOn.get(key) ?? known.get(key);
        if (product && !product.trackBatch) {
          await run("product.update", {
            id: product.id,
            changes: { trackBatch: true },
          });
          product = { ...product, trackBatch: true };
          turnedOn.set(key, product);
        }
        if (!product) {
          const id = newId();
          const packs = packsOf(v);
          const purchasePrice = Math.max(1, Math.round(v.cost / v.mrpPer));
          const fields = {
            name: v.name,
            nameBn: "",
            sku: "",
            barcode: "",
            categoryId: null,
            unit: "tab" as const,
            purchasePrice,
            sellingPrice: Math.max(
              1,
              derivedSellingPrice({ mrp: v.mrp, mrpPer: v.mrpPer }) ?? 1,
            ),
            lowStockThreshold: 0,
            description: "",
            isActive: true,
            ...(packs.length > 0 ? { packs } : {}),
            mrp: v.mrp,
            mrpPer: v.mrpPer,
            trackBatch: true,
          };
          await run("product.create", {
            ...fields,
            id,
            openingStock: 0,
            openingMovementId: newId(),
          });
          product = { ...fields, id, stock: 0 };
          created.set(key, product);
        }
        rows.push(rowOf(product, v));
      }
      onRows(rows);
      toast.success(
        t("added", {
          n: f.integer(rows.length),
          m: f.integer(created.size),
        }),
      );
      onOpenChange(false);
    } catch (error) {
      // What was made so far stays (the products exist now); their rows still go to the grid.
      if (rows.length > 0) onRows(rows);
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !saving && onOpenChange(o)}
      title={t("title")}
      description={t("hint", { max: f.integer(MAX_SETUP_ROWS) })}
    >
      <div className="flex flex-col gap-3" data-testid="opening-paste-dialog">
        <p className="rounded-lg bg-muted/60 p-2 font-mono text-[11px] text-muted-foreground">
          {templateText(OPENING_COLUMNS.map((c) => columnTitle(c.key)))}
        </p>
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={8}
          placeholder={t("placeholder")}
          aria-label={t("title")}
          className="font-mono text-xs"
          data-testid="opening-paste-text"
        />
        {checked.length > 0 ? (
          <div className="flex flex-col gap-1 text-sm">
            <p>
              {t("summary", {
                good: f.integer(good.length),
                bad: f.integer(bad.length),
                create: f.integer(toCreate.size),
              })}
            </p>
            {toTrack.size > 0 ? (
              <p
                className="text-xs text-muted-foreground"
                data-testid="opening-paste-track"
              >
                {t("tracking", { n: f.integer(toTrack.size) })}
              </p>
            ) : null}
            {bad.length > 0 ? (
              <ul
                className="max-h-32 overflow-auto text-xs text-destructive"
                data-testid="opening-paste-problems"
              >
                {bad.slice(0, 20).map(({ r, i }) => (
                  <li key={i}>
                    {t("rowProblem", {
                      row: f.integer(i + 1),
                      problems: Object.entries(r.issues)
                        .map(
                          ([col, issue]) =>
                            `${columnTitle(col)}: ${t(`issues.${issue}` as never)}`,
                        )
                        .join(", "),
                    })}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            {t("cancel")}
          </Button>
          <Button
            onClick={() => void add()}
            disabled={!known || good.length === 0 || saving}
            data-testid="opening-paste-add"
          >
            {saving ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : (
              <ClipboardPaste aria-hidden />
            )}
            {t("add", { n: f.integer(good.length) })}
          </Button>
        </div>
      </div>
    </ResponsiveDialog>
  );
}
