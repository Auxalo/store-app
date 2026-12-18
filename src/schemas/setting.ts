import { type ZodType, z } from "zod";
import {
  BUSINESS_TYPE_SETTING_KEY,
  BUSINESS_TYPES,
  CASH_ROUNDING_SETTING_KEY,
  MAX_CASH_STEP,
  MAX_COMPANY_CAPS,
  PHARMACIST_GRADES,
  PHARMACY_ACCREDITATIONS,
  PHARMACY_POLICY_SETTING_KEY,
  PHARMACY_PROFILE_SETTING_KEY,
  RX_LEVELS,
} from "@/lib/business-type";
import { CASH_ROUNDING_MODES } from "@/lib/sale-math";

export const settingKeySchema = z.string().min(1).max(100);

const bp = z.number().int().min(0).max(10_000);
const text = (max: number) => z.string().trim().max(max);
const ymd = z.iso.date();

/** A pharmacist who works (or worked) at the shop: printed on the receipt while on duty. */
export const pharmacistSchema = z.object({
  name: text(120).min(1),
  /** Pharmacy Council registration no. */
  regNo: text(40).default(""),
  grade: z.enum(PHARMACIST_GRADES),
  from: ymd,
  to: ymd.nullable().optional(),
});

/** The pharmacy's licences and pharmacists (see src/lib/business-type.ts pharmacyProfileOf). */
export const pharmacyProfileSchema = z.object({
  drugLicenceNo: text(60).optional(),
  drugLicenceExpiry: ymd.nullable().optional(),
  tradeLicenceNo: text(60).optional(),
  binNo: text(40).optional(),
  dncLicenceNo: text(60).optional(),
  dncLicenceExpiry: ymd.nullable().optional(),
  accreditation: z.enum(PHARMACY_ACCREDITATIONS).optional(),
  pharmacists: z.array(pharmacistSchema).max(50).default([]),
});

const rxLevel = z.enum(RX_LEVELS);

/**
 * The pharmacy's rules (`pharmacy.policy`, plan §8.4). Every key is optional (src/lib/business-type.ts
 * pharmacyPolicyOf fills the defaults). A narcotic's level is read as `require` whatever is saved.
 */
export const pharmacyPolicySchema = z.object({
  defaultDiscountBp: bp.optional(),
  receiptShowBatch: z.boolean().optional(),
  cashierMaxDiscountBp: bp.optional(),
  /** The most a company's medicines may get off, by catalog company id. */
  companyMaxDiscountBp: z
    .record(z.string().min(1).max(64), bp)
    .refine((caps) => Object.keys(caps).length <= MAX_COMPANY_CAPS, {
      error: "tooMany",
    })
    .optional(),
  rx: z
    .object({
      antibiotic: rxLevel.optional(),
      psychotropic: rxLevel.optional(),
      narcotic: rxLevel.optional(),
    })
    .optional(),
  receiptSignatureLine: z.boolean().optional(),
});

/**
 * The shape some settings must have. Both the device and the server check a value against it (it is
 * part of the command's own schema), so a broken value never reaches a shop. Any other key takes any
 * JSON value, as before.
 */
export const SETTING_SCHEMAS: Record<string, ZodType> = {
  [BUSINESS_TYPE_SETTING_KEY]: z.enum(BUSINESS_TYPES),
  [CASH_ROUNDING_SETTING_KEY]: z.object({
    mode: z.enum(CASH_ROUNDING_MODES),
    step: z.number().int().min(0).max(MAX_CASH_STEP),
  }),
  [PHARMACY_POLICY_SETTING_KEY]: pharmacyPolicySchema,
  [PHARMACY_PROFILE_SETTING_KEY]: pharmacyProfileSchema,
};

/** A value that does not fit its key's schema (keys without one take any JSON). */
const valueFitsKey = (
  s: { key: string; value: unknown },
  ctx: z.RefinementCtx,
) => {
  const schema = SETTING_SCHEMAS[s.key];
  if (schema && !schema.safeParse(s.value).success)
    ctx.addIssue({
      code: "custom",
      path: ["value"],
      message: "invalidSetting",
    });
};

const settingBase = z.object({
  key: settingKeySchema,
  value: z.json(),
});

export const settingSetInput = settingBase.superRefine(valueFitsKey);
export const settingSetPayload = settingBase
  .extend({
    baseVersion: z.number().int().min(0),
  })
  .superRefine(valueFitsKey);
