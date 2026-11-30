"use client";

import { ArrowLeft, Plus, Star } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useTaxSetting } from "@/hooks/use-tax";
import { useFormat } from "@/i18n/use-format";
import { newId } from "@/lib/ids";
import { parseDecimal } from "@/lib/numerals";
import type { TaxConfig } from "@/lib/tax";
import { cn } from "@/lib/utils";

/**
 * VAT / tax for the shop. Off: nothing about tax shows anywhere. On: whether prices include the tax,
 * and the tax categories (name and rate), one of them the default that every product follows unless
 * it has its own category or "No tax" on its page. A category is turned off, never deleted, so old
 * sales stay as they were. Only the owner changes it.
 */
export function TaxScreen() {
  const t = useTranslations("customize.tax");
  const tn = useTranslations("common");
  const tp = useTranslations("products");
  const f = useFormat();
  const { role } = useProfile();
  const { config, save } = useTaxSetting();
  const mayChange = can(role, "settings.manage");
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [rate, setRate] = useState("");
  const [tried, setTried] = useState(false);
  const nameId = useId();
  const rateId = useId();

  if (!can(role, "product.edit")) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {tp("noAccess")}
      </p>
    );
  }

  async function apply(next: TaxConfig) {
    setSaving(true);
    try {
      await save(next);
      toast.success(t("saved"));
      return true;
    } catch {
      toast.error(tn("somethingWrong"));
      return false;
    } finally {
      setSaving(false);
    }
  }

  const percent = parseDecimal(rate);
  const rateOk = Number.isFinite(percent) && percent > 0 && percent <= 100;
  const nameOk = name.trim() !== "";

  async function add() {
    setTried(true);
    if (!rateOk || !nameOk) return;
    const id = newId();
    const ok = await apply({
      ...config,
      rates: [
        ...config.rates,
        {
          id,
          name: name.trim(),
          rate: Math.round(percent * 100),
          active: true,
        },
      ],
      // The first category becomes the default.
      defaultId: config.defaultId || id,
    });
    if (ok) {
      setName("");
      setRate("");
      setTried(false);
    }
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
                  disabled={!mayChange || saving}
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
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">{t("ratesTitle")}</h3>
            {config.rates.length === 0 ? (
              <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">
                {t("noRates")}
              </p>
            ) : (
              <ul className="flex flex-col gap-2" data-testid="tax-rates">
                {config.rates.map((r) => {
                  const isDefault = r.id === config.defaultId;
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
                    </li>
                  );
                })}
              </ul>
            )}

            {mayChange ? (
              <form
                className="flex flex-col gap-2 rounded-xl border bg-card p-3 sm:flex-row sm:items-end"
                onSubmit={(e) => {
                  e.preventDefault();
                  void add();
                }}
              >
                <div className="flex flex-1 flex-col gap-1">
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
                <div className="flex flex-col gap-1 sm:w-28">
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
                <Button type="submit" disabled={saving} data-testid="tax-add">
                  <Plus aria-hidden />
                  {t("add")}
                </Button>
              </form>
            ) : null}
            {tried && (!nameOk || !rateOk) ? (
              <p className="text-xs text-destructive">{t("addInvalid")}</p>
            ) : null}
            <p className="text-sm text-muted-foreground">{t("ratesHint")}</p>
          </section>
        </>
      ) : null}

      {mayChange ? null : (
        <p className="text-sm text-muted-foreground">{t("ownerOnly")}</p>
      )}
    </div>
  );
}
