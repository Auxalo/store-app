import { type ZodType, z } from "zod";
import {
  BUSINESS_TYPE_SETTING_KEY,
  BUSINESS_TYPES,
  CASH_ROUNDING_SETTING_KEY,
  MAX_CASH_STEP,
  PHARMACY_POLICY_SETTING_KEY,
} from "@/lib/business-type";
import { CASH_ROUNDING_MODES } from "@/lib/sale-math";

export const settingKeySchema = z.string().min(1).max(100);

const bp = z.number().int().min(0).max(10_000);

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
  [PHARMACY_POLICY_SETTING_KEY]: z.object({
    defaultDiscountBp: bp.optional(),
    receiptShowBatch: z.boolean().optional(),
  }),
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
