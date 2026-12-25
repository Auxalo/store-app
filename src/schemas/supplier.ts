import * as z from "zod";
import { MAX_COMMISSION_BP, MAX_VAT_BP, TP_MODES } from "@/lib/tp-modes";
import { idSchema } from "./common";

const text = (max: number) => z.string().trim().max(max);

// Validators WITHOUT defaults (edits are built from these; see the note in schemas/product.ts).
const shape = {
  name: text(120).min(1, { error: "required" }),
  phone: text(30),
  email: text(120),
  address: text(200),
  contactPerson: text(120),
  notes: text(500),
  // Pharmacy purchasing (plan §7.3, §13.2; Phase 3). All optional: a grocery supplier has none.
  /** The TP cell's mode, remembered for this supplier (src/lib/tp-modes.ts). */
  tpMode: z.enum(TP_MODES),
  /** The supplier's default VAT on TP, basis points (2.4% = 240), for mode "tpVat". */
  vatBp: z.number().int().min(0).max(MAX_VAT_BP),
  /** The supplier's default commission off MRP, basis points (12% = 1200), for mode "mrpLess". */
  commissionBp: z.number().int().min(0).max(MAX_COMMISSION_BP),
  /** The manufacturers (catalog company ids) this supplier brings: today's order, company returns. */
  companyIds: z.array(z.string().trim().min(1).max(64)).max(100),
};

export const supplierFieldsSchema = z.object({
  ...shape,
  phone: shape.phone.default(""),
  email: shape.email.default(""),
  address: shape.address.default(""),
  contactPerson: shape.contactPerson.default(""),
  notes: shape.notes.default(""),
  tpMode: shape.tpMode.optional(),
  vatBp: shape.vatBp.optional(),
  commissionBp: shape.commissionBp.optional(),
  companyIds: shape.companyIds.optional(),
});

export const supplierChangesSchema = z
  .object(shape)
  .partial()
  .refine((changes) => Object.keys(changes).length > 0, { error: "required" });

export const supplierCreateInput = supplierFieldsSchema.extend({
  id: idSchema,
});
export const supplierCreatePayload = supplierCreateInput;

export const supplierUpdateInput = z.object({
  id: idSchema,
  changes: supplierChangesSchema,
});
export const supplierUpdatePayload = supplierUpdateInput.extend({
  baseVersion: z.number().int().min(0),
});

export const supplierDeleteInput = z.object({ id: idSchema });
export const supplierDeletePayload = supplierDeleteInput.extend({
  baseVersion: z.number().int().min(0),
});
