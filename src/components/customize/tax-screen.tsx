"use client";

import { ArrowLeft, Pencil, Plus, Star, Trash2 } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useCategories } from "@/data/hooks";
import type { Category } from "@/db/local/types";
import { useBusinessType } from "@/hooks/use-business-type";
import { useTaxSetting } from "@/hooks/use-tax";
import { useFormat } from "@/i18n/use-format";
import { newId } from "@/lib/ids";
import { parseDecimal } from "@/lib/numerals";
import type { TaxConfig, TaxRate } from "@/lib/tax";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/stores/preferences";

/**
 * VAT / tax for the shop. Off: nothing about tax shows anywhere. On: whether prices include the tax,
 * and the tax categories (name, rate, the product categories they apply to), one of them the default.
 * A product uses its own choice, else its product category's tax, else the default. Editing or
 * deleting a tax never changes old receipts: every sale keeps the name and rate it was sold with.
 * Only the owner changes it.
 */
export function TaxScreen() {
  const t = useTranslations("customize.tax");
  const tn = useTranslations("common");
  const tp = useTranslations("products");
  const tv = useTranslations("validation");
  const refusal = useRefusalText();
  // A pharmacy's MRPs include VAT: tax is never added on top while it is one (the device and the
  // server refuse it).
  const pharmacy = useBusinessType() === "pharmacy";
  const f = useFormat();
  const locale = usePreferences((s) => s.locale);
  const { role } = useProfile();
  const { config, save } = useTaxSetting();
  const categories = useCategories()?.filter((c) => c.isActive) ?? [];
  const mayChange = can(role, "settings.manage");
  const [saving, setSaving] = useState(false);
  /** The tax being edited, "new" for a new one, null when the dialog is closed. */
  const [editing, setEditing] = useState<TaxRate | "new" | null>(null);

  if (!can(role, "product.edit")) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {tp("noAccess")}
      </p>
    );
  }

  const catName = (c: Category) =>
    locale === "bn" && c.nameBn ? c.nameBn : c.name;
  const catNames = (ids: string[]) =>
    categories
      .filter((c) => ids.includes(c.id))
      .map(catName)
      .join(", ");

  async function apply(next: TaxConfig) {
    setSaving(true);
    try {
      await save(next);
      toast.success(t("saved"));
      return true;
    } catch (error) {
      toast.error(refusal(error));
      return false;
    } finally {
      setSaving(false);
    }
  }

  /** Saves a new or edited tax. A product category belongs to one tax only: it moves here. */
  async function saveRate(rate: TaxRate) {
    const others = config.rates
      .filter((r) => r.id !== rate.id)
      .map((r) => ({
        ...r,
        categoryIds: r.categoryIds.filter((c) => !rate.categoryIds.includes(c)),
      }));
    const exists = config.rates.some((r) => r.id === rate.id);
    const rates = exists
      ? config.rates.map(
          (r) =>
            (r.id === rate.id
              ? rate
              : others.find((o) => o.id === r.id)) as TaxRate,
        )
      : [...others, rate];
    // The first tax becomes the default.
    const defaultId = config.defaultId || (rate.active ? rate.id : "");
    return apply({ ...config, rates, defaultId });
  }

  async function deleteRate(id: string) {
    return apply({
      ...config,
      rates: config.rates.filter((r) => r.id !== id),
      defaultId: config.defaultId === id ? "" : config.defaultId,
    });
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <Link
        href="/customize"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
        {tn("back")}
      </Link>
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>

      <label
        htmlFor="tax-enabled"
        className="flex items-center gap-3 rounded-xl border bg-card p-4"
      >
        <span className="min-w-0 flex-1">
          <span className="block font-medium">{t("enabled")}</span>
          <span className="block text-sm text-muted-foreground">
            {t("enabledHint")}
          </span>
        </span>
        <Switch
          id="tax-enabled"
          checked={config.enabled}
          disabled={!mayChange || saving}
          onCheckedChange={(on) => void apply({ ...config, enabled: on })}
          data-testid="tax-enabled"
        />
      </label>

      {config.enabled ? (
        <>
          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">{t("pricesTitle")}</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              {[true, false].map((inclusive) => (
                <button
                  key={String(inclusive)}
                  type="button"
                  disabled={!mayChange || saving || (pharmacy && !inclusive)}
                  aria-pressed={config.inclusive === inclusive}
                  onClick={() => {
                    if (config.inclusive !== inclusive)
                      void apply({ ...config, inclusive });
                  }}
                  data-testid={inclusive ? "tax-inclusive" : "tax-on-top"}
                  className={cn(
                    "rounded-xl border bg-card p-3 text-start transition-colors",
                    mayChange && "hover:bg-muted/40",
                    config.inclusive === inclusive &&
                      "border-primary bg-primary/5",
                  )}
                >
                  <span className="block font-medium">
                    {t(inclusive ? "inclusive" : "onTop")}
                  </span>
                  <span className="block text-sm text-muted-foreground">
                    {t(inclusive ? "inclusiveHint" : "onTopHint")}
                  </span>
                </button>
              ))}
            </div>
            {pharmacy ? (
              <p
                className="text-sm text-muted-foreground"
                data-testid="tax-pharmacy"
              >
                {tv("pharmacyNeedsInclusiveTax")}
              </p>
            ) : null}
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t("ratesTitle")}</h3>
              {mayChange ? (
                <Button
                  size="sm"
                  onClick={() => setEditing("new")}
                  disabled={saving}
                  data-testid="tax-add"
                >
                  <Plus aria-hidden />
                  {t("add")}
                </Button>
              ) : null}
            </div>
            {config.rates.length === 0 ? (
              <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">
                {t("noRates")}
              </p>
            ) : (
              <ul className="flex flex-col gap-2" data-testid="tax-rates">
                {config.rates.map((r) => {
                  const isDefault = r.id === config.defaultId;
                  const applies = catNames(r.categoryIds);
                  return (
                    <li
                      key={r.id}
                      className={cn(
                        "flex items-center gap-3 rounded-xl border bg-card p-3",
                        !r.active && "opacity-60",
                      )}
                      data-testid="tax-rate"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium">
                          {r.name} · {f.number(r.rate / 100)}%
                        </span>
                        {applies ? (
                          <span
                            className="block truncate text-xs text-muted-foreground"
                            data-testid="tax-applies"
                          >
                            {t("appliesTo", { names: applies })}
                          </span>
                        ) : null}
                        {isDefault ? (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
                            <Star className="size-3 fill-current" aria-hidden />
                            {t("default")}
                          </span>
                        ) : r.active && mayChange ? (
                          <button
                            type="button"
                            className="text-xs text-muted-foreground underline-offset-2 hover:underline"
                            disabled={saving}
                            onClick={() =>
                              void apply({ ...config, defaultId: r.id })
                            }
                            data-testid="tax-make-default"
                          >
                            {t("makeDefault")}
                          </button>
                        ) : null}
                      </span>
                      <Switch
                        checked={r.active}
                        disabled={!mayChange || saving}
                        aria-label={t("active")}
                        onCheckedChange={(on) =>
                          void apply({
                            ...config,
                            rates: config.rates.map((x) =>
                              x.id === r.id ? { ...x, active: on } : x,
                            ),
                            defaultId: !on && isDefault ? "" : config.defaultId,
                          })
                        }
                        data-testid="tax-rate-active"
                      />
                      {mayChange ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={t("edit")}
                          onClick={() => setEditing(r)}
                          disabled={saving}
                          data-testid="tax-edit"
                        >
                          <Pencil aria-hidden />
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="text-sm text-muted-foreground">{t("ratesHint")}</p>
          </section>
        </>
      ) : null}

      {mayChange ? null : (
        <p className="text-sm text-muted-foreground">{t("ownerOnly")}</p>
      )}

      <TaxRateDialog
        editing={editing}
        onClose={() => setEditing(null)}
        config={config}
        categories={categories}
        catName={catName}
        saving={saving}
        onSave={saveRate}
        onDelete={deleteRate}
      />
    </div>
  );
}

/** Add or edit one tax: name, rate, and the product categories it applies to; delete it. */
function TaxRateDialog({
  editing,
  onClose,
  config,
  categories,
  catName,
  saving,
  onSave,
  onDelete,
}: {
  editing: TaxRate | "new" | null;
  onClose: () => void;
  config: TaxConfig;
  categories: Category[];
  catName: (c: Category) => string;
  saving: boolean;
  onSave: (rate: TaxRate) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
}) {
  const t = useTranslations("customize.tax");
  const tn = useTranslations("common");
  const f = useFormat();
  const nameId = useId();
  const rateId = useId();
  const [name, setName] = useState("");
  const [rate, setRate] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [tried, setTried] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const current = editing && editing !== "new" ? editing : null;

  // Start from the tax being edited (or blank) each time the dialog opens.
  useEffect(() => {
    if (!editing) return;
    setName(current?.name ?? "");
    setRate(current ? String(f.number(current.rate / 100)) : "");
    setPicked(current?.categoryIds ?? []);
    setTried(false);
    setConfirmDelete(false);
  }, [editing, current, f]);

  const percent = parseDecimal(rate);
  const rateOk = Number.isFinite(percent) && percent > 0 && percent <= 100;
  const nameOk = name.trim() !== "";

  async function submit() {
    setTried(true);
    if (!rateOk || !nameOk) return;
    const ok = await onSave({
      id: current?.id ?? newId(),
      name: name.trim(),
      rate: Math.round(percent * 100),
      active: current?.active ?? true,
      categoryIds: picked,
    });
    if (ok) onClose();
  }

  /** The other tax a product category is linked to now (it moves here if picked). */
  const linkedElsewhere = (categoryId: string) =>
    config.rates.find(
      (r) => r.id !== current?.id && r.categoryIds.includes(categoryId),
    );

  return (
    <ResponsiveDialog
      open={editing !== null}
      onOpenChange={(o) => !o && !saving && onClose()}
      title={current ? t("editTitle") : t("addTitle")}
    >
      <form
        className="flex flex-col gap-3"
        data-testid="tax-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="grid grid-cols-[1fr_7rem] gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={nameId} className="text-sm font-medium">
              {t("name")}
            </label>
            <Input
              id={nameId}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("namePlaceholder")}
              maxLength={40}
              aria-invalid={tried && !nameOk}
              data-testid="tax-name"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={rateId} className="text-sm font-medium">
              {t("rate")}
            </label>
            <Input
              id={rateId}
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              inputMode="decimal"
              placeholder="22"
              aria-invalid={tried && !rateOk}
              data-testid="tax-rate-input"
            />
          </div>
        </div>
        {tried && (!nameOk || !rateOk) ? (
          <p className="-mt-1 text-xs text-destructive">{t("addInvalid")}</p>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">{t("applyTo")}</span>
          <span className="text-xs text-muted-foreground">
            {t("applyToHint")}
          </span>
          {categories.length === 0 ? (
            <p className="rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">
              {t("noProductCategories")}
            </p>
          ) : (
            <ul
              className="flex max-h-56 flex-col gap-1 overflow-y-auto rounded-lg border p-2"
              data-testid="tax-categories"
            >
              {categories.map((c) => {
                const other = linkedElsewhere(c.id);
                const checked = picked.includes(c.id);
                return (
                  <li key={c.id}>
                    <label
                      htmlFor={`tax-cat-${c.id}`}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 hover:bg-muted/50"
                    >
                      <Checkbox
                        id={`tax-cat-${c.id}`}
                        checked={checked}
                        onCheckedChange={(on) =>
                          setPicked((p) =>
                            on ? [...p, c.id] : p.filter((x) => x !== c.id),
                          )
                        }
                        data-testid="tax-category"
                      />
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {catName(c)}
                      </span>
                      {other && !checked ? (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {other.name} {f.number(other.rate / 100)}%
                        </span>
                      ) : null}
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="mt-1 flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
          {current ? (
            <Button
              type="button"
              variant={confirmDelete ? "destructive" : "ghost"}
              className={cn(!confirmDelete && "text-destructive")}
              disabled={saving}
              onClick={async () => {
                if (!confirmDelete) return setConfirmDelete(true);
                if (await onDelete(current.id)) onClose();
              }}
              data-testid="tax-delete"
            >
              <Trash2 aria-hidden />
              {confirmDelete ? t("deleteConfirm") : t("delete")}
            </Button>
          ) : null}
          <span className="hidden flex-1 sm:block" />
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={saving}
          >
            {tn("cancel")}
          </Button>
          <Button type="submit" disabled={saving} data-testid="tax-save">
            {tn("save")}
          </Button>
        </div>
        {current ? (
          <p className="text-xs text-muted-foreground">{t("editNote")}</p>
        ) : null}
      </form>
    </ResponsiveDialog>
  );
}
