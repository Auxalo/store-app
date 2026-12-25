import * as z from "zod";
import { RX_KINDS } from "@/lib/rx";

/**
 * Prescriptions (plan §8.5, §13.2, N14): the optional `rx` block a sale carries, and the record it
 * writes (`rxRecords/${saleId}:rx`, src/lib/rx.ts rxRecordOf). Messages are i18n keys in
 * "validation".
 */

const text = (max: number) => z.string().trim().max(max);
const ymd = z.iso.date();

/** The captured prescription, as the device sends it with `sale.create`. */
export const rxBlockInput = z.object({
  patient: z
    .object({
      name: text(120).default(""),
      age: z.number().int().min(0).max(150).optional(),
      phone: text(30).optional(),
    })
    .default({ name: "" }),
  doctor: z
    .object({
      name: text(120).default(""),
      /** BMDC reg. no. */
      regNo: text(40).optional(),
      qualification: text(120).optional(),
    })
    .default({ name: "" }),
  rxDate: ymd.optional(),
  rxRef: text(60).optional(),
  /** "প্রেসক্রিপশন নেই": the reason chip. */
  noRxReason: text(120).nullable().optional(),
  /** A monthly / repeat prescription. */
  repeat: z.boolean().optional(),
});
export type RxBlockInput = z.infer<typeof rxBlockInput>;

const loose = (max: number) => z.string().max(max).optional().catch(undefined);

/**
 * The block as the server reads it from a pushed sale: never a reason to refuse the sale (that
 * would erase a real sale on the device). Odd fields are dropped, a broken block is dropped whole.
 */
export const rxBlockPayload = z
  .object({
    patient: z
      .object({
        name: z.string().max(400).catch(""),
        age: z.number().int().min(0).max(200).optional().catch(undefined),
        phone: loose(100),
      })
      .catch({ name: "" }),
    doctor: z
      .object({
        name: z.string().max(400).catch(""),
        regNo: loose(200),
        qualification: loose(400),
      })
      .catch({ name: "" }),
    rxDate: loose(40),
    rxRef: loose(200),
    noRxReason: z.string().max(400).nullable().optional().catch(undefined),
    repeat: z.boolean().optional().catch(undefined),
  })
  .optional()
  .catch(undefined);

/** A stored Rx record (what the pull and the online API carry; the patient may be stripped). */
export const rxRecordSchema = z.object({
  id: z.string().min(1).max(80),
  storeId: z.string().max(80).optional(),
  saleId: z.string().min(1).max(64),
  invoiceNo: z.string().max(40),
  kinds: z.array(z.enum(RX_KINDS)).max(RX_KINDS.length),
  patient: z.object({
    name: z.string().max(400),
    age: z.number().int().optional(),
    phone: z.string().max(100).optional(),
  }),
  doctor: z.object({
    name: z.string().max(400),
    regNo: z.string().max(200).optional(),
    qualification: z.string().max(400).optional(),
  }),
  rxDate: z.string().max(40).optional(),
  rxRef: z.string().max(200).optional(),
  rxKey: z.string().max(80).optional(),
  noRxReason: z.string().max(400).nullable().optional(),
  repeat: z.boolean().optional(),
  lines: z.array(
    z.object({
      itemIndex: z.number().int().min(0),
      productId: z.string().max(64),
      productName: z.string().max(400),
      batchIds: z.array(z.string().max(200)),
      qtyBase: z.number().int(),
      rx: z.string().max(40),
    }),
  ),
  flags: z.array(z.string().max(40)).optional(),
  voided: z.boolean().optional(),
  patientHidden: z.boolean().optional(),
  createdBy: z.string().max(64),
  createdAt: z.string().max(40),
});
export type RxRecordRow = z.infer<typeof rxRecordSchema>;
