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
  /** A category in use is turned off instead of deleted, so old sales stay as they were. */
  active: boolean;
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
    rates: rates.map((r) => ({ ...r, active: r.active !== false })),
  };
}

/**
 * The tax a product is sold with: its own category, else the shop's default; none when tax is off,
 * the product says "No tax", or its category is turned off and there is no default.
 */
export function taxForProduct(
  taxId: string | undefined,
  config: TaxConfig,
): { taxRate: number; taxName: string } {
  const none = { taxRate: 0, taxName: "" };
  if (!config.enabled || taxId === NO_TAX) return none;
  const live = (id: string) =>
    config.rates.find((r) => r.id === id && r.active && r.rate > 0);
  const rate = (taxId ? live(taxId) : undefined) ?? live(config.defaultId);
  return rate ? { taxRate: rate.rate, taxName: rate.name } : none;
}

/** "22" or "5,5" style percent text from hundredths (the % sign is added by the caller). */
export const ratePercent = (rate: number) => rate / 100;
