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

/**
 * What the counter does for a controlled class (plan §8.5):
 *   - record: no prompt; the sale is in the registers (an optional patient / doctor field);
 *   - ask: a sheet at Complete that can be answered "প্রেসক্রিপশন নেই" with a reason (2 taps);
 *   - require: the prescription's details must be given (patient, doctor, reg. no.).
 */
export const RX_LEVELS = ["record", "ask", "require"] as const;
export type RxLevel = (typeof RX_LEVELS)[number];
export const rxLevelRank = (level: RxLevel) => RX_LEVELS.indexOf(level);

/** The prescription classes a shop sets a level for (plain `rx`, otc and unknown never prompt). */
export const RX_POLICY_KINDS = [
  "antibiotic",
  "psychotropic",
  "narcotic",
] as const;
export type RxPolicyKind = (typeof RX_POLICY_KINDS)[number];

export interface PharmacyPolicy {
  /** Discount every line gets unless the product says otherwise, in basis points (500 = 5%). */
  defaultDiscountBp: number;
  /** Print the batch on the receipt (from Phase 1B). */
  receiptShowBatch: boolean;
  /**
   * The most a cashier may give off a bill on their own, in basis points of what the lines are
   * listed at (src/lib/discount-cap.ts capCheck). Above it needs a manager's PIN.
   */
  cashierMaxDiscountBp: number;
  /** The most any line of a company's medicines may get off, by catalog company id (bp). */
  companyMaxDiscountBp: Record<string, number>;
  /** What the counter asks for each controlled class. A narcotic is never below `require`. */
  rx: Record<RxPolicyKind, RxLevel>;
  /** Print a signature line on bills with an antibiotic (plan §18 Q6). */
  receiptSignatureLine: boolean;
}

export const DEFAULT_RX_LEVELS: Readonly<Record<RxPolicyKind, RxLevel>> = {
  antibiotic: "record",
  psychotropic: "record",
  narcotic: "require",
};

export const DEFAULT_PHARMACY_POLICY: PharmacyPolicy = {
  defaultDiscountBp: 0,
  receiptShowBatch: true,
  cashierMaxDiscountBp: 1000,
  companyMaxDiscountBp: {},
  rx: { ...DEFAULT_RX_LEVELS },
  receiptSignatureLine: true,
};

/** Most company caps a policy keeps (the schema refuses more). */
export const MAX_COMPANY_CAPS = 500;

const isBp = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 10_000;

const isRxLevel = (value: unknown): value is RxLevel =>
  RX_LEVELS.includes(value as RxLevel);

/**
 * The levels a saved value gives each class, a missing or broken one taking its default. A narcotic
 * is always `require` (Narcotics Control Act: licence and prescription), whatever is saved.
 */
export function rxLevelsOf(value: unknown): Record<RxPolicyKind, RxLevel> {
  const v =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  return {
    antibiotic: isRxLevel(v.antibiotic)
      ? v.antibiotic
      : DEFAULT_RX_LEVELS.antibiotic,
    psychotropic: isRxLevel(v.psychotropic)
      ? v.psychotropic
      : DEFAULT_RX_LEVELS.psychotropic,
    narcotic: "require",
  };
}

/** A saved value as a policy; anything missing or broken takes its default. */
export function pharmacyPolicyOf(value: unknown): PharmacyPolicy {
  if (!value || typeof value !== "object") return DEFAULT_PHARMACY_POLICY;
  const v = value as Partial<Record<keyof PharmacyPolicy, unknown>>;
  const caps: Record<string, number> = {};
  if (v.companyMaxDiscountBp && typeof v.companyMaxDiscountBp === "object")
    for (const [companyId, bp] of Object.entries(v.companyMaxDiscountBp))
      if (companyId && isBp(bp)) caps[companyId] = bp;
  return {
    defaultDiscountBp: isBp(v.defaultDiscountBp)
      ? v.defaultDiscountBp
      : DEFAULT_PHARMACY_POLICY.defaultDiscountBp,
    receiptShowBatch:
      typeof v.receiptShowBatch === "boolean"
        ? v.receiptShowBatch
        : DEFAULT_PHARMACY_POLICY.receiptShowBatch,
    cashierMaxDiscountBp: isBp(v.cashierMaxDiscountBp)
      ? v.cashierMaxDiscountBp
      : DEFAULT_PHARMACY_POLICY.cashierMaxDiscountBp,
    companyMaxDiscountBp: caps,
    rx: rxLevelsOf(v.rx),
    receiptSignatureLine:
      typeof v.receiptSignatureLine === "boolean"
        ? v.receiptSignatureLine
        : DEFAULT_PHARMACY_POLICY.receiptSignatureLine,
  };
}

/**
 * What the server keeps of the pharmacy's policy and licences on the store doc (and the cached
 * shopGate), so checking a pushed sale costs no extra read (plan §3.1). Worked out from the two
 * saved settings whenever either is set (`setting.set`), on the device and the server alike.
 */
export interface PharmacyGate {
  cashierMaxDiscountBp: number;
  defaultDiscountBp: number;
  /** The shop has a narcotics (DNC) licence no. on its profile. */
  dncLicence: boolean;
  /** The levels per controlled class (a narcotic: always `require`). */
  rx: Record<RxPolicyKind, RxLevel>;
}

export function pharmacyGateOf(
  policyValue: unknown,
  profileValue: unknown,
): PharmacyGate {
  const policy = pharmacyPolicyOf(policyValue);
  return {
    cashierMaxDiscountBp: policy.cashierMaxDiscountBp,
    defaultDiscountBp: policy.defaultDiscountBp,
    dncLicence: pharmacyProfileOf(profileValue).dncLicenceNo.trim() !== "",
    rx: policy.rx,
  };
}

/** A gate as stored (anything missing or broken: the defaults, no DNC licence). */
export function pharmacyGateFrom(value: unknown): PharmacyGate {
  const v =
    value && typeof value === "object"
      ? (value as Partial<Record<keyof PharmacyGate, unknown>>)
      : {};
  return {
    cashierMaxDiscountBp: isBp(v.cashierMaxDiscountBp)
      ? v.cashierMaxDiscountBp
      : DEFAULT_PHARMACY_POLICY.cashierMaxDiscountBp,
    defaultDiscountBp: isBp(v.defaultDiscountBp)
      ? v.defaultDiscountBp
      : DEFAULT_PHARMACY_POLICY.defaultDiscountBp,
    dncLicence: v.dncLicence === true,
    rx: rxLevelsOf(v.rx),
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

/** The pharmacy's licences and pharmacists, for the receipt and the registers. A synced setting. */
export const PHARMACY_PROFILE_SETTING_KEY = "pharmacy.profile";

export const PHARMACY_ACCREDITATIONS = [
  "none",
  "model_pharmacy",
  "model_medicine_shop",
] as const;
export type PharmacyAccreditation = (typeof PHARMACY_ACCREDITATIONS)[number];

export const PHARMACIST_GRADES = ["A", "B", "C"] as const;

export interface Pharmacist {
  name: string;
  /** Pharmacy Council registration no. (printed as typed, never localised). */
  regNo: string;
  grade: (typeof PHARMACIST_GRADES)[number];
  /** "YYYY-MM-DD": working here from, and (when they left) until. */
  from: string;
  to?: string | null;
}

export interface PharmacyProfile {
  drugLicenceNo: string;
  drugLicenceExpiry: string | null;
  tradeLicenceNo: string;
  binNo: string;
  dncLicenceNo: string;
  dncLicenceExpiry: string | null;
  accreditation: PharmacyAccreditation;
  pharmacists: Pharmacist[];
}

export const EMPTY_PHARMACY_PROFILE: PharmacyProfile = {
  drugLicenceNo: "",
  drugLicenceExpiry: null,
  tradeLicenceNo: "",
  binNo: "",
  dncLicenceNo: "",
  dncLicenceExpiry: null,
  accreditation: "none",
  pharmacists: [],
};

const textOf = (value: unknown) => (typeof value === "string" ? value : "");
const dateOf = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;

/** A saved value as a profile; anything missing or broken is empty. */
export function pharmacyProfileOf(value: unknown): PharmacyProfile {
  if (!value || typeof value !== "object") return EMPTY_PHARMACY_PROFILE;
  const v = value as Record<string, unknown>;
  const pharmacists = Array.isArray(v.pharmacists)
    ? v.pharmacists.flatMap((raw): Pharmacist[] => {
        if (!raw || typeof raw !== "object") return [];
        const p = raw as Record<string, unknown>;
        const grade = PHARMACIST_GRADES.find((g) => g === p.grade);
        const from = dateOf(p.from);
        if (!textOf(p.name) || !grade || !from) return [];
        return [
          {
            name: textOf(p.name),
            regNo: textOf(p.regNo),
            grade,
            from,
            to: dateOf(p.to),
          },
        ];
      })
    : [];
  return {
    drugLicenceNo: textOf(v.drugLicenceNo),
    drugLicenceExpiry: dateOf(v.drugLicenceExpiry),
    tradeLicenceNo: textOf(v.tradeLicenceNo),
    binNo: textOf(v.binNo),
    dncLicenceNo: textOf(v.dncLicenceNo),
    dncLicenceExpiry: dateOf(v.dncLicenceExpiry),
    accreditation:
      PHARMACY_ACCREDITATIONS.find((a) => a === v.accreditation) ?? "none",
    pharmacists,
  };
}

/** The pharmacist on duty on `day` ("YYYY-MM-DD"): the latest one who started by then and had not left. */
export function pharmacistOn(
  profile: Pick<PharmacyProfile, "pharmacists">,
  day: string,
): Pharmacist | null {
  let current: Pharmacist | null = null;
  for (const p of profile.pharmacists)
    if (p.from <= day && (!p.to || p.to >= day))
      if (!current || p.from > current.from) current = p;
  return current;
}
