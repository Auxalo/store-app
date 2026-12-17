"use client";

import { ArrowRight, Loader2, Repeat } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCommand } from "@/data/hooks";
import type { Product } from "@/db/local/types";
import { usePackQty, useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { rebaseAmounts } from "@/lib/catalog";
import { newId } from "@/lib/ids";
import { bnToEn } from "@/lib/numerals";
import { derivedSellingPrice, type PackLevel, packProblem } from "@/lib/packs";
import type { UnitCode } from "@/lib/units";
import { medicineDraft } from "../catalog/facts";
import type { CatalogHit } from "../catalog/search";

/** Units a level of the old product's unit can become (it was counted in strips or boxes). */
const LEVEL_UNITS = new Set(["strip", "box"]);

/**
 * The new product of a rebase (plan §5.6): counted in `unit`, its old unit becomes a level of
 * `factor` (a strip of 10 tablets), the old levels grow by `factor`, prices per base unit shrink.
 */
export function rebasedProduct(
  old: Product,
  unit: UnitCode,
  factor: number,
  name: string,
  id: string,
) {
  const levels: PackLevel[] = [];
  if (factor > 1 && LEVEL_UNITS.has(old.unit) && old.unit !== unit)
    levels.push({ unit: old.unit, base: factor });
  for (const l of old.packs ?? [])
    if (l.unit !== unit && !levels.some((v) => v.unit === l.unit))
      levels.push({ ...l, base: l.base * factor });
  levels.sort((a, b) => a.base - b.base);
  const packs = levels.slice(0, 2);
  const mrp = old.mrp ?? null;
  const mrpPer = mrp ? (old.mrpPer ?? 1) * factor : null;
  const { purchasePrice } = rebaseAmounts(old, factor);
  return {
    id,
    name,
    nameBn: "",
    sku: old.sku ?? "",
    barcode: old.barcode ?? "",
    categoryId: old.categoryId ?? null,
    unit,
    purchasePrice,
    sellingPrice:
      (mrp ? derivedSellingPrice({ mrp, mrpPer }) : null) ??
      Math.max(1, Math.round(old.sellingPrice / factor)),
    lowStockThreshold: (old.lowStockThreshold ?? 0) * factor,
    description: old.description ?? "",
    isActive: true,
    taxId: old.taxId ?? "",
    packs,
    ...(mrp ? { mrp, mrpPer } : {}),
    aliases: old.aliases ?? "",
    ...(old.maxDiscountBp !== undefined && old.maxDiscountBp !== null
      ? { maxDiscountBp: old.maxDiscountBp }
      : {}),
    trackBatch: true,
  };
}

/**
 * Changing the unit a product is counted in, once it has history (plan §5.6): a new product in
 * the new unit takes over the stock (× factor) at the cost ÷ factor; the old one is hidden and
 * keeps its sales. From "link my products" (the catalog counts tablets, the shop counted strips)
 * and from the medicine's page.
 */
export function RebaseDialog({
  product,
  hit,
  onClose,
  onDone,
}: {
  /** The product to rebase (null: closed). */
  product: Product | null;
  /** The catalog medicine it becomes (its unit and name), when linking. */
  hit?: CatalogHit | null;
  onClose: () => void;
  onDone?: (newProductId: string) => void;
}) {
  const t = useTranslations("pharmacy.rebase");
  return (
    <ResponsiveDialog
      open={!!product}
      onOpenChange={(open) => !open && onClose()}
      title={t("title")}
      description={product?.name}
    >
      {product ? (
        <RebaseForm
          key={`${product.id}:${hit?.item.id ?? ""}`}
          product={product}
          hit={hit ?? null}
          onClose={onClose}
          onDone={onDone}
        />
      ) : null}
    </ResponsiveDialog>
  );
}

function RebaseForm({
  product,
  hit,
  onClose,
  onDone,
}: {
  product: Product;
  hit: CatalogHit | null;
  onClose: () => void;
  onDone?: (newProductId: string) => void;
}) {
  const t = useTranslations("pharmacy.rebase");
  const tc = useTranslations("common");
  const tv = useTranslations("validation");
  const f = useFormat();
  const packQty = usePackQty();
  const units = useUnits();
  const run = useCommand();
  const refusal = useRefusalText();
  const { role } = useProfile();
  const ids = { unit: useId(), factor: useId() };
  const draft = useMemo(() => (hit ? medicineDraft(hit) : null), [hit]);

  const [unit, setUnit] = useState<UnitCode>(
    (draft?.unit as UnitCode | undefined) ??
      (product.unit === "strip" ? "tab" : product.unit),
  );
  const [factorText, setFactorText] = useState(
    product.unit === "strip" ? "10" : "",
  );
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);

  const factor = /^\d+$/.test(bnToEn(factorText.trim()))
    ? Number.parseInt(bnToEn(factorText.trim()), 10)
    : 0;
  const sameUnit = unit === product.unit;
  const name = draft?.name ?? product.name;
  const next =
    factor >= 1 ? rebasedProduct(product, unit, factor, name, "") : null;
  const problem =
    factor < 1 || factor > 100_000
      ? "invalidNumber"
      : sameUnit && factor === 1
        ? "sameUnit"
        : next
          ? packProblem(unit, next.packs, units.decimals)
          : null;
  const amounts = rebaseAmounts(product, Math.max(1, factor));

  async function save() {
    setTried(true);
    if (problem || saving || !next) return;
    setSaving(true);
    const id = newId();
    try {
      await run("product.rebase", {
        id: newId(),
        fromId: product.id,
        newProduct: { ...next, id },
        factor,
        ...(draft ? { pharmacy: { ...draft.pharmacy, overrides: [] } } : {}),
      });
      toast.success(t("done"));
      onDone?.(id);
      onClose();
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-3"
      data-testid="rebase"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="text-sm text-muted-foreground">{t("intro")}</p>
      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.unit} className="text-sm font-medium">
            {t("newUnit")}
          </label>
          <Select
            value={unit}
            onValueChange={(v) => {
              setUnit(v as UnitCode);
              setTried(false);
            }}
            disabled={!!draft}
          >
            <SelectTrigger id={ids.unit} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(units.active.some((u) => u.code === unit)
                ? units.active
                : [...units.active, ...units.all.filter((u) => u.code === unit)]
              ).map((u) => (
                <SelectItem key={u.code} value={u.code}>
                  {units.name(u.code)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.factor} className="text-sm font-medium">
            {t("factor", {
              unit: units.name(unit),
              old: units.name(product.unit),
            })}
          </label>
          <Input
            id={ids.factor}
            value={factorText}
            onChange={(e) => {
              setFactorText(e.target.value);
              setTried(false);
            }}
            inputMode="numeric"
            aria-invalid={tried && !!problem}
            data-testid="rebase-factor"
          />
        </div>
      </div>
      {tried && problem ? (
        <p className="text-xs text-destructive" role="alert">
          {problem === "sameUnit" ? t("sameUnit") : tv(problem as never)}
        </p>
      ) : null}

      {next && !problem ? (
        <div
          className="flex flex-col gap-1 rounded-lg bg-muted/50 p-3 text-sm"
          data-testid="rebase-preview"
        >
          <p className="font-medium">{name}</p>
          <p className="flex flex-wrap items-center gap-2">
            <span>{packQty(product.stock, product)}</span>
            <ArrowRight className="size-3.5 rtl:rotate-180" aria-hidden />
            <span className="font-medium">
              {packQty(amounts.inQty, { unit, packs: next.packs })}
            </span>
          </p>
          {can(role, "purchasePrice.view") ? (
            <p className="text-xs text-muted-foreground">
              {t("cost", {
                unit: units.name(unit),
                value: f.money(amounts.purchasePrice),
              })}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">{t("history")}</p>
        </div>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          type="button"
          variant="outline"
          onClick={onClose}
          disabled={saving}
        >
          {tc("cancel")}
        </Button>
        <Button type="submit" disabled={saving} data-testid="rebase-save">
          {saving ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <Repeat aria-hidden />
          )}
          {t("confirm")}
        </Button>
      </div>
    </form>
  );
}
