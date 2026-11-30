/**
 * VAT / tax. Off unless the shop turns it on. The shop keeps a few tax categories (name and rate),
 * one of them the default: a product follows the default unless it has its own category or "No tax".
 * Rates are in hundredths of a percent (2200 = 22%), so 5,5% fits too.
 */
export interface TaxRate {
  id: string;
  name: string;
  /** Hundredths of a percent: 2200 = 22%. */
  rate: number;
  /** Off: products fall back as if it were not there (old sales keep what they were sold with). */
  active: boolean;
  /** Product categories whose products get this tax (unless a product picks its own). */
  categoryIds: string[];
}

export interface TaxConfig {
  enabled: boolean;
  /** Prices include the tax (Italy) or the tax is added on top (Bangladesh). */
  inclusive: boolean;
  defaultId: string;
  rates: TaxRate[];
}

/** The shop's tax setup is one synced shop setting. */
export const TAX_SETTING_KEY = "tax.config";

/** A product's tax choice: "" = the shop's default, NO_TAX = none, anything else = a category id. */
export const NO_TAX = "none";

export const NO_TAX_CONFIG: TaxConfig = {
  enabled: false,
  inclusive: true,
  defaultId: "",
  rates: [],
};

/** A saved value as a tax setup; anything broken or missing is "tax off". */
export function taxConfigOf(value: unknown): TaxConfig {
  if (!value || typeof value !== "object") return NO_TAX_CONFIG;
  const v = value as Partial<TaxConfig>;
  const rates = Array.isArray(v.rates)
    ? v.rates.filter(
        (r): r is TaxRate =>
          !!r &&
          typeof r.id === "string" &&
          typeof r.name === "string" &&
          Number.isInteger(r.rate) &&
          r.rate >= 0 &&
          r.rate <= 10_000,
      )
    : [];
  return {
    enabled: v.enabled === true,
    inclusive: v.inclusive !== false,
    defaultId: typeof v.defaultId === "string" ? v.defaultId : "",
    rates: rates.map((r) => ({
      ...r,
      active: r.active !== false,
      categoryIds: Array.isArray(r.categoryIds)
        ? r.categoryIds.filter((c): c is string => typeof c === "string")
        : [],
    })),
  };
}

/**
 * The tax a product is sold with, first match wins: the product's own choice ("No tax" included),
 * then the tax its product category is linked to, then the shop's default. None when tax is off.
 * A tax that was deleted or turned off is skipped, so the product falls back to the next one.
 */
export function taxForProduct(
  taxId: string | undefined,
  config: TaxConfig,
  categoryId?: string | null,
): { taxRate: number; taxName: string } {
  const none = { taxRate: 0, taxName: "" };
  if (!config.enabled || taxId === NO_TAX) return none;
  const usable = (r: TaxRate | undefined) =>
    r?.active && r.rate > 0 ? r : undefined;
  const rate =
    (taxId ? usable(config.rates.find((r) => r.id === taxId)) : undefined) ??
    (categoryId
      ? usable(
          config.rates.find(
            (r) => r.active && r.categoryIds.includes(categoryId),
          ),
        )
      : undefined) ??
    usable(config.rates.find((r) => r.id === config.defaultId));
  return rate ? { taxRate: rate.rate, taxName: rate.name } : none;
}

/** "22" or "5,5" style percent text from hundredths (the % sign is added by the caller). */
export const ratePercent = (rate: number) => rate / 100;

/**
 * The one tax line on a receipt: the tax's name ("IVA", "VAT") when all of the bill's taxes share it,
 * else `fallback`; and the amount, all rates together. Null when the bill had no tax.
 */
export function receiptTaxLine(
  sale: { tax?: number; taxes?: Array<{ name: string; tax: number }> },
  fallback: string,
): { label: string; amount: number } | null {
  const taxes = sale.taxes ?? [];
  if (taxes.length === 0) return null;
  const names = new Set(taxes.map((x) => x.name.trim()).filter(Boolean));
  const label = names.size === 1 ? [...names][0] : fallback;
  return { label, amount: sale.tax ?? taxes.reduce((n, x) => n + x.tax, 0) };
}
