import {
  CURRENCY_SETTING_KEY,
  type CurrencyCode,
  currencyCodeOf,
  currencyOf,
} from "./currency";
import { CASH_ROUNDING_MODES, type CashRoundingMode } from "./sale-math";
import { TAX_SETTING_KEY, type TaxConfig, taxConfigOf } from "./tax";
import type { BusinessType } from "./units";

export type { BusinessType } from "./units";

/**
 * What kind of shop this is. One synced shop setting (absent = retail), mirrored by the server onto
 * the store (`stores.businessType`) the way the time zone is. A grocery shop never has it set, so
 * everything keeps working exactly as before.
 */
export const BUSINESS_TYPE_SETTING_KEY = "store.businessType";
export const BUSINESS_TYPES = ["retail", "pharmacy"] as const;

export const isBusinessType = (value: unknown): value is BusinessType =>
  BUSINESS_TYPES.includes(value as BusinessType);

/** A saved value as a business type; anything unknown or missing is retail. */
export const businessTypeOf = (value: unknown): BusinessType =>
  isBusinessType(value) ? value : "retail";

/**
 * Why a shop cannot become a pharmacy yet, as an i18n key, or null when it can. MRPs are printed in
 * taka and include VAT, so a pharmacy needs taka prices and tax inside the prices.
 */
export function pharmacySwitchProblem(shop: {
  currency: CurrencyCode;
  tax: Pick<TaxConfig, "enabled" | "inclusive">;
}): "pharmacyNeedsTaka" | "pharmacyNeedsInclusiveTax" | null {
  if (shop.currency !== "BDT") return "pharmacyNeedsTaka";
  if (shop.tax.enabled && !shop.tax.inclusive)
    return "pharmacyNeedsInclusiveTax";
  return null;
}

/** The settings a pharmacy depends on: what kind of shop it is, its currency and its tax. */
export const PHARMACY_GUARDED_KEYS: readonly string[] = [
  BUSINESS_TYPE_SETTING_KEY,
  CURRENCY_SETTING_KEY,
  TAX_SETTING_KEY,
];

/**
 * Why saving `value` under `key` would leave a pharmacy without taka prices or with tax added on
 * top of the MRP, or null. Checked when a shop becomes a pharmacy AND while it is one: changing
 * the currency or the tax afterwards would charge above the printed MRP. `shop` holds the saved
 * values (raw, as stored) of the three settings; any other key is never a problem.
 */
export function pharmacySettingProblem(
  key: string,
  value: unknown,
  shop: { businessType: unknown; currency: unknown; tax: unknown },
): "pharmacyNeedsTaka" | "pharmacyNeedsInclusiveTax" | null {
  if (!PHARMACY_GUARDED_KEYS.includes(key)) return null;
  const next = {
    businessType: key === BUSINESS_TYPE_SETTING_KEY ? value : shop.businessType,
    currency: key === CURRENCY_SETTING_KEY ? value : shop.currency,
    tax: key === TAX_SETTING_KEY ? value : shop.tax,
  };
  if (next.businessType !== "pharmacy") return null;
  return pharmacySwitchProblem({
    currency: currencyCodeOf(next.currency),
    tax: taxConfigOf(next.tax),
  });
}

/** How the shop rounds a bill's total. A synced shop setting; absent = the default below. */
export const CASH_ROUNDING_SETTING_KEY = "store.cashRounding";

export interface CashRoundingSetting {
  mode: CashRoundingMode;
  /** Minor units (100 = to the whole taka); 0 or 1 = not rounded. */
  step: number;
}

/**
 * The biggest step a shop may round to. A sale's rounding must stay within −99..+50 poisha (see
 * src/schemas/sale.ts), which every mode keeps to with a step up to 100.
 */
export const MAX_CASH_STEP = 100;

/** A saved value as a rounding setting, or null when it is missing or broken. */
export function cashRoundingSettingOf(
  value: unknown,
): CashRoundingSetting | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<CashRoundingSetting>;
  if (!CASH_ROUNDING_MODES.includes(v.mode as CashRoundingMode)) return null;
  if (
    typeof v.step !== "number" ||
    !Number.isInteger(v.step) ||
    v.step < 0 ||
    v.step > MAX_CASH_STEP
  )
    return null;
  return { mode: v.mode as CashRoundingMode, step: v.step };
}

/**
 * The rounding a shop's sales get: its own `store.cashRounding` setting when it has one; else a
 * pharmacy rounds to the whole taka, never above MRP; else the currency's own step (today's
 * behaviour for every grocery shop: euro to 5 cents, taka not at all).
 */
export function effectiveCashRounding(shop: {
  setting?: unknown;
  businessType: BusinessType;
  currency: CurrencyCode | undefined;
}): CashRoundingSetting {
  const own = cashRoundingSettingOf(shop.setting);
  if (own) return own;
  if (shop.businessType === "pharmacy")
    return { mode: "nearestCapped", step: 100 };
  return { mode: "nearest", step: currencyOf(shop.currency).cashStep };
}

/** The pharmacy's own rules. A synced shop setting; every key is optional. */
export const PHARMACY_POLICY_SETTING_KEY = "pharmacy.policy";

export interface PharmacyPolicy {
  /** Discount every line gets unless the product says otherwise, in basis points (500 = 5%). */
  defaultDiscountBp: number;
  /** Print the batch on the receipt (from Phase 1B). */
  receiptShowBatch: boolean;
}

export const DEFAULT_PHARMACY_POLICY: PharmacyPolicy = {
  defaultDiscountBp: 0,
  receiptShowBatch: true,
};

/** A saved value as a policy; anything missing or broken takes its default. */
export function pharmacyPolicyOf(value: unknown): PharmacyPolicy {
  if (!value || typeof value !== "object") return DEFAULT_PHARMACY_POLICY;
  const v = value as Partial<PharmacyPolicy>;
  const bp = v.defaultDiscountBp;
  return {
    defaultDiscountBp:
      typeof bp === "number" && Number.isInteger(bp) && bp >= 0 && bp <= 10_000
        ? bp
        : DEFAULT_PHARMACY_POLICY.defaultDiscountBp,
    receiptShowBatch:
      typeof v.receiptShowBatch === "boolean"
        ? v.receiptShowBatch
        : DEFAULT_PHARMACY_POLICY.receiptShowBatch,
  };
}

/**
 * The discount a line gets by default, in basis points: the shop's default, never above what the
 * product allows (`maxDiscountBp`: absent = no limit of its own, 0 = never discounted).
 */
export function defaultDiscountBp(
  policy: Pick<PharmacyPolicy, "defaultDiscountBp">,
  product: { maxDiscountBp?: number | null },
): number {
  const cap = product.maxDiscountBp;
  return typeof cap === "number"
    ? Math.min(policy.defaultDiscountBp, Math.max(0, cap))
    : policy.defaultDiscountBp;
}
