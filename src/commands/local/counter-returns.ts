import { can } from "@/auth/permissions";
import type { StoreDB } from "@/db/local/db";
import type { Batch } from "@/db/local/types";
import { resolveBatchId } from "@/lib/batches";
import {
  NO_INVOICE_RETURN_PERMISSION,
  noInvoiceUnitPrice,
} from "@/lib/counter-returns";
import { lineTotal } from "@/lib/qty";
import { resolveSplit } from "@/lib/refund";
import { returnTotal } from "@/schemas/return";
import type { CommandInput, CommandPayload } from "../definitions";
import { NotFoundError, PermissionError } from "../errors";
import type { LocalContext } from "./registry";
import { nextDocNo } from "./sales";

/** Why an invoice-less line was not put back, when nothing was said (the server says the same). */
export const NO_INVOICE_DISCARD = "no_invoice";

/**
 * An invoice-less customer return (bought elsewhere, plan §9.1, Phase 4; §12 row 49): refused by
 * default, a manager (owner) may take one back at the current cost of the batch it is said to be
 * from (its average; the product's purchase price without a batch). It is never put back on the
 * shelf, so it writes no movement; the refund is handed back in cash (there is no customer on a
 * bill to credit). The server audits it.
 */
export async function noInvoiceReturn(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"saleReturn.create">,
  now: string,
): Promise<CommandPayload<"saleReturn.create">> {
  if (!can(ctx.role, NO_INVOICE_RETURN_PERMISSION))
    throw new PermissionError(NO_INVOICE_RETURN_PERMISSION);

  const lines = [];
  for (const [itemIndex, line] of input.lines.entries()) {
    const product = await db.products.get(line.productId);
    if (!product) throw new NotFoundError("product");
    const { batches: _named, ...rest } = line;
    const factor = line.factor ?? 1;
    const qtyBase = line.qty * factor;
    // The batch it is said to be from (a batch merged since: the one that holds its stock now).
    const named = line.batches?.find((p) => p.batchId)?.batchId ?? null;
    let batch: Batch | undefined;
    if (named) {
      const own = new Map(
        (
          await db.batches.where("productId").equals(line.productId).toArray()
        ).map((b) => [b.id, b]),
      );
      batch = own.get(resolveBatchId(named, own));
    }
    const unitPrice = noInvoiceUnitPrice(batch, product.purchasePrice, factor);
    lines.push({
      ...rest,
      itemIndex,
      factor,
      qtyBase,
      unitPrice,
      amount: lineTotal(unitPrice, line.qty),
      ...(batch ? { batches: [{ batchId: batch.id, qty: qtyBase }] } : {}),
      // Never back on the shelf.
      restock: false,
      discardReason: line.discardReason || NO_INVOICE_DISCARD,
    });
  }

  const returnNo = await nextDocNo(db, ctx.deviceId, now, "R");
  const total = returnTotal(lines);
  const split = resolveSplit(total, input, false);
  await db.returns.add({
    id: input.id,
    storeId: ctx.storeId,
    kind: "sale",
    returnNo,
    refId: "",
    refNo: "",
    partyId: null,
    partyName: "",
    lines: lines.map((l) => ({
      itemIndex: l.itemIndex,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      factor: l.factor,
      qtyBase: l.qtyBase,
      unitAmount: l.unitPrice,
      amount: l.amount,
      ...(l.batches ? { batches: l.batches } : {}),
      restock: false,
      discardReason: l.discardReason,
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: "cash",
    restock: false,
    notes: input.notes,
    noInvoice: true,
    ...(input.exchangeSaleId ? { exchangeSaleId: input.exchangeSaleId } : {}),
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  });
  return {
    ...input,
    lines,
    restock: false,
    cashBack: split.cashBack,
    settlement: "cash",
    returnNo,
    customerId: null,
  };
}
