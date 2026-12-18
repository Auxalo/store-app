import type { StoreDB } from "@/db/local/db";
import { batchesByProducts } from "@/db/local/queries/batches";
import type {
  Batch,
  Product,
  ReturnDoc,
  ReturnSettlementDoc,
} from "@/db/local/types";
import { resolveBatchId } from "@/lib/batches";
import {
  batchReturnValue,
  isSettlementDoc,
  replacementLanded,
  settlementIds,
  settlementProblem,
} from "@/lib/company-returns";
import { divRound } from "@/lib/money";
import { purchaseLineBase } from "@/lib/purchase-math";
import { resolveSplit, type Split } from "@/lib/refund";
import { qtyByProduct } from "@/lib/sale-math";
import { returnTotal } from "@/schemas/return";
import type { CommandInput, CommandPayload } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
import {
  addMovements,
  checkBatchId,
  ensureBatch,
  expectedBatchId,
  type MovementSpec,
} from "./batches";
import {
  adjustParty,
  liveProductIds,
  ownMovements,
  reverseMovements,
} from "./purchasing";
import type { LocalContext } from "./registry";
import { nextDocNo } from "./sales";

/**
 * Company (expiry) returns on the device, "কোম্পানি ফেরত" (plan §9.3, Phase 4):
 *   - a purchase return made from the builder, without a purchase (`purchaseReturn.create` with
 *     no `purchaseId`): each line leaves its batch at the batch's average cost;
 *   - its settlements (`purchaseReturn.settle`): credit off the supplier's account (ledger
 *     `${id}:l`), cash IN, a write-off, or replacement goods (purchase `${id}:pu`, free lines
 *     carrying their share of the claim, movements `${id}:pu:m${i}`);
 *   - a settlement keyed in wrong, cancelled (`purchaseReturn.settleVoid`): ledger `${id}:vl`, the
 *     replacement purchase's goods leave again (`${id}:pu:vm${i}`), its cash counts back out.
 * The rules are src/lib/company-returns.ts, shared with the server.
 */

/** What a purchase return's record says of its money ("later": none yet). */
export const settlementOf = (
  asked: "cash" | "credit" | "later",
  split: Split,
): "cash" | "credit" | "later" =>
  asked === "later" ? "later" : split.credited > 0 ? "credit" : "cash";

/** A company return's own fields, kept only when given (a grocery return is stored as before). */
export const companyFields = (input: {
  repName?: string;
  slipNo?: string;
  companyId?: string | null;
  companyName?: string;
}): Partial<ReturnDoc> => ({
  ...(input.repName ? { repName: input.repName } : {}),
  ...(input.slipNo ? { slipNo: input.slipNo } : {}),
  ...(input.companyId ? { companyId: input.companyId } : {}),
  ...(input.companyName ? { companyName: input.companyName } : {}),
});

/** A company return's settlements on this device (they share its `refId`), cancelled ones too. */
export async function settlementsOf(
  db: StoreDB,
  returnId: string,
): Promise<ReturnSettlementDoc[]> {
  return (await db.returns.where("refId").equals(returnId).toArray()).filter(
    (r) => isSettlementDoc(r),
  ) as unknown as ReturnSettlementDoc[];
}

// ---------------------------------------------------------------------------------------------
// purchaseReturn.create without a purchase

export async function companyReturnCreate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"purchaseReturn.create">,
  now: string,
): Promise<CommandPayload<"purchaseReturn.create">> {
  const supplierId = input.supplierId ?? null;
  const supplier = supplierId ? await db.suppliers.get(supplierId) : undefined;
  if (!supplier || supplier.deletedAt) throw new NotFoundError("supplier");

  const live = await liveProductIds(
    db,
    input.lines.map((l) => l.productId),
  );
  const products = new Map<string, Product>();
  for (const id of live) {
    const product = await db.products.get(id);
    if (product) products.set(id, product);
  }
  const byId = new Map<string, Batch>();
  for (const list of (
    await batchesByProducts(
      db,
      input.lines.filter((l) => l.batchId).map((l) => l.productId),
    )
  ).values())
    for (const b of list) byId.set(b.id, b);

  // Each line leaves its batch (a batch merged since: the one that holds it now), worth the
  // batch's average cost (more than it holds is the manager's to confirm on the screen).
  const lines = input.lines.map((line) => {
    const product = products.get(line.productId);
    const factor = line.factor ?? 1;
    const qtyBase = line.qtyBase ?? line.qty * factor;
    const batch = line.batchId
      ? byId.get(resolveBatchId(line.batchId, byId))
      : undefined;
    if (line.batchId && (!batch || batch.productId !== line.productId))
      throw new ConflictError("invalidBatch");
    const amount = product
      ? batchReturnValue(
          batch ?? { costTotal: 0, costQty: 0 },
          product.purchasePrice,
          qtyBase,
        )
      : (line.amount ?? 0);
    return {
      ...line,
      factor,
      qtyBase,
      batchId: batch?.id ?? null,
      amount,
      unitCost: divRound(amount * 1000, line.qty),
    };
  });

  const returnNo = await nextDocNo(db, ctx.deviceId, now, "PR");
  const total = returnTotal(lines);
  const split = resolveSplit(total, input, true);
  const settlement = settlementOf(input.settlement, split);

  const specs: MovementSpec[] = [];
  for (const [index, line] of lines.entries()) {
    if (!products.has(line.productId)) continue;
    specs.push({
      id: `${input.id}:m${index}`,
      productId: line.productId,
      type: "purchase_return",
      qtyDelta: -line.qtyBase,
      note: returnNo,
      refType: "purchase_return",
      refId: input.id,
      batchId: line.batchId,
      costDelta: line.batchId ? -line.amount : undefined,
    });
  }
  await addMovements(db, ctx, specs, now);
  for (const [productId, qty] of qtyByProduct(
    lines.map((l) => ({ productId: l.productId, qty: l.qtyBase })),
  )) {
    const product = products.get(productId);
    if (!product) continue;
    const current = await db.products.get(productId);
    if (current)
      await db.products.update(productId, {
        stock: current.stock - qty,
        version: current.version + 1,
        updatedAt: now,
      });
  }
  if (split.credited > 0)
    await adjustParty(
      db,
      ctx,
      "supplier",
      supplier.id,
      -split.credited,
      {
        type: "purchase_return",
        id: input.id,
        ledgerId: `${input.id}:l`,
        note: returnNo,
      },
      now,
    );

  await db.returns.add({
    id: input.id,
    storeId: ctx.storeId,
    kind: "purchase",
    returnNo,
    // No purchase it goes back against.
    refId: "",
    refNo: "",
    partyId: supplier.id,
    partyName: supplier.name,
    lines: lines.map((l) => ({
      itemIndex: l.itemIndex,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      factor: l.factor,
      qtyBase: l.qtyBase,
      ...(l.batchId ? { batchId: l.batchId } : {}),
      amount: l.amount,
      unitAmount: l.unitCost,
      ...(l.reason ? { reason: l.reason } : {}),
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement,
    restock: false,
    notes: input.notes,
    ...companyFields(input),
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  });
  return {
    ...input,
    lines,
    cashBack: split.cashBack,
    settlement,
    returnNo,
    supplierId: supplier.id,
  };
}

// ---------------------------------------------------------------------------------------------
// purchaseReturn.settle

/** The company return a settlement is for: an active purchase return made with settlement "later". */
async function laterReturn(db: StoreDB, returnId: string) {
  const ret = await db.returns.get(returnId);
  if (!ret || isSettlementDoc(ret) || ret.kind !== "purchase")
    throw new NotFoundError("return");
  if (ret.status === "voided") throw new ConflictError("RETURN_VOIDED");
  if (ret.settlement !== "later") throw new ConflictError("NOT_LATER");
  return ret;
}

export async function purchaseReturnSettle(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"purchaseReturn.settle">,
  now: string,
): Promise<CommandPayload<"purchaseReturn.settle">> {
  if (await db.returns.get(input.id))
    throw new AlreadyExistsError("settlement");
  const ret = await laterReturn(db, input.returnId);
  const supplierId = ret.partyId;
  const supplier = supplierId ? await db.suppliers.get(supplierId) : undefined;
  const hasSupplier = !!supplier && !supplier.deletedAt;
  const problem = settlementProblem(
    { ...input, replacementValue: input.replacement?.value ?? 0 },
    hasSupplier,
  );
  if (problem === "empty") throw new ConflictError("settlementEmpty");
  if (problem === "supplierForDue") throw new Error("NO_SUPPLIER");

  if (input.credited > 0 && supplierId)
    await adjustParty(
      db,
      ctx,
      "supplier",
      supplierId,
      -input.credited,
      {
        type: "return_settlement",
        id: input.id,
        ledgerId: settlementIds.ledger(input.id),
        note: ret.returnNo,
      },
      now,
    );

  let replacement = input.replacement;
  let replacementPurchaseNo: string | undefined;
  if (replacement) {
    replacementPurchaseNo = await nextDocNo(db, ctx.deviceId, now, "P");
    replacement = await receiveReplacement(
      db,
      ctx,
      input.id,
      ret,
      replacement,
      replacementPurchaseNo,
      now,
    );
  }

  const replacementValue = replacement?.value ?? 0;
  const record: ReturnSettlementDoc = {
    id: input.id,
    storeId: ctx.storeId,
    kind: "settlement",
    type: "settlement",
    returnId: ret.id,
    refId: ret.id,
    refNo: ret.returnNo,
    partyId: ret.partyId,
    partyName: ret.partyName,
    credited: input.credited,
    cashBack: input.cashBack,
    method: input.method,
    writeOff: input.writeOff,
    replacementValue,
    replacementPurchaseId: replacement ? settlementIds.purchase(input.id) : null,
    total:
      input.credited + input.cashBack + input.writeOff + replacementValue,
    lines: [],
    settlement: input.credited > 0 ? "credit" : "cash",
    restock: false,
    notes: input.notes,
    status: "active",
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  };
  await db.returns.add(record as unknown as ReturnDoc);
  return {
    ...input,
    ...(replacement
      ? {
          replacement,
          replacementPurchaseId: settlementIds.purchase(input.id),
          replacementPurchaseNo,
        }
      : {}),
    supplierId: ret.partyId,
  };
}

type Replacement = NonNullable<CommandInput<"purchaseReturn.settle">["replacement"]>;

/**
 * Replacement goods (rows 54): a purchase `${settleId}:pu` from the return's supplier with only free
 * lines, each into its batch at its share of the claim (spread by TP), so the batches' cost is the
 * claim and nothing is owed for it (its total is 0). Returns the lines as the device received them
 * (their batch and share).
 */
async function receiveReplacement(
  db: StoreDB,
  ctx: LocalContext,
  settleId: string,
  ret: ReturnDoc,
  replacement: Replacement,
  purchaseNo: string,
  now: string,
): Promise<Replacement> {
  const purchaseId = settlementIds.purchase(settleId);
  if (await db.purchases.get(purchaseId))
    throw new AlreadyExistsError("purchase");
  const landed = replacementLanded(replacement.lines, replacement.value);
  const products = new Map<string, Product>();
  for (const id of new Set(replacement.lines.map((l) => l.productId))) {
    const product = await db.products.get(id);
    if (product && !product.deletedAt) products.set(id, product);
  }

  const lines = replacement.lines.map((line, index) => {
    const product = products.get(line.productId);
    const base = { ...line, landedValue: landed[index] };
    if (!product?.trackBatch || line.expiry === null)
      return { ...base, batchId: null };
    const identity = { batchNo: line.batchNo, expiry: line.expiry };
    const batchId =
      line.batchId ?? expectedBatchId(ctx.storeId, product.id, identity);
    checkBatchId(ctx.storeId, product.id, { ...identity, batchId });
    return { ...base, batchId };
  });

  for (const line of lines) {
    if (line.batchId === null || line.expiry === null) continue;
    await ensureBatch(
      db,
      ctx,
      line.productId,
      {
        batchId: line.batchId,
        batchNo: line.batchNo,
        expiry: line.expiry,
        mfgDate: line.mfgDate,
        mrp: line.mrp,
        mrpPer: line.mrpPer,
        boxBase: line.boxBase,
        supplierId: ret.partyId,
        firstPurchaseId: purchaseId,
        receivedAt: replacement.date,
      },
      now,
    );
  }

  await db.purchaseItems.bulkAdd(
    lines.map((line, index) => ({
      id: `${purchaseId}:i${index}`,
      purchaseId,
      productId: line.productId,
      productName: line.productName,
      productNameBn: line.productNameBn,
      unit: line.unit,
      // Nothing paid: all of it came free, at its share of the claim.
      qty: 0,
      unitCost: 0,
      discount: 0,
      lineTotal: 0,
      ...(line.factor !== 1 ? { factor: line.factor } : {}),
      freeQty: line.freeQty,
      ...(line.batchId !== null
        ? {
            batchId: line.batchId,
            batchNo: line.batchNo,
            expiry: line.expiry,
            mfgDate: line.mfgDate,
          }
        : {}),
      ...(line.mrp ? { mrp: line.mrp, mrpPer: line.mrpPer ?? 1 } : {}),
      ...(line.boxBase ? { boxBase: line.boxBase } : {}),
      landed: line.landedValue,
      createdAt: now,
    })),
  );

  const specs: MovementSpec[] = lines.flatMap((line, index) =>
    products.has(line.productId)
      ? [
          {
            id: settlementIds.movement(settleId, index),
            productId: line.productId,
            type: "purchase" as const,
            qtyDelta: purchaseLineBase({
              qty: 0,
              freeQty: line.freeQty,
              factor: line.factor,
            }),
            note: purchaseNo,
            refType: "purchase",
            refId: purchaseId,
            batchId: line.batchId,
            costDelta: line.batchId !== null ? line.landedValue : undefined,
          },
        ]
      : [],
  );
  await addMovements(db, ctx, specs, now);
  const stockIn = new Map<string, number>();
  for (const m of specs)
    stockIn.set(m.productId, (stockIn.get(m.productId) ?? 0) + m.qtyDelta);
  for (const [productId, qty] of stockIn) {
    const product = await db.products.get(productId);
    if (product)
      await db.products.update(productId, {
        stock: product.stock + qty,
        ...(product.stockStatus === "uncounted"
          ? { stockStatus: "tracked" as const }
          : {}),
        version: product.version + 1,
        updatedAt: now,
      });
  }

  await db.purchases.add({
    id: purchaseId,
    storeId: ctx.storeId,
    purchaseNo,
    invoiceRef: ret.returnNo,
    supplierId: ret.partyId,
    supplierName: ret.partyName,
    date: replacement.date,
    subtotal: 0,
    discount: 0,
    total: 0,
    paid: 0,
    due: 0,
    paymentMethod: "cash",
    notes: "",
    itemCount: lines.length,
    replacementFor: ret.id,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
  });
  return { ...replacement, lines };
}

// ---------------------------------------------------------------------------------------------
// purchaseReturn.settleVoid

export async function purchaseReturnSettleVoid(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"purchaseReturn.settleVoid">,
  now: string,
): Promise<CommandPayload<"purchaseReturn.settleVoid">> {
  const found = await db.returns.get(input.settleId);
  if (!found || !isSettlementDoc(found)) throw new NotFoundError("settlement");
  const s = found as unknown as ReturnSettlementDoc;
  if (s.status === "voided") throw new AlreadyExistsError("void");

  // The replacement goods leave again, as a cancelled purchase's do (refused while something was
  // returned from them).
  let lines: CommandPayload<"purchaseReturn.settleVoid">["lines"] = [];
  const purchaseId = settlementIds.purchase(s.id);
  const purchase = await db.purchases.get(purchaseId);
  if (purchase && purchase.status !== "voided") {
    const returned = await db.returns
      .where("refId")
      .equals(purchase.id)
      .filter((r) => r.kind === "purchase" && r.status !== "voided")
      .count();
    if (returned > 0) throw new ConflictError("HAS_RETURNS");
    const stock = await reverseMovements(
      db,
      ctx,
      purchase.id,
      await ownMovements(db, purchase.id),
      "purchase_void",
      purchase.purchaseNo,
      now,
    );
    lines = stock
      .filter((l) => l.qty > 0)
      .map((l) => ({
        productId: l.productId,
        qty: l.qty,
        ...(l.batchId ? { batchId: l.batchId } : {}),
        ...(l.costDelta !== undefined ? { costDelta: l.costDelta } : {}),
      }));
    await db.purchases.update(purchase.id, {
      status: "voided",
      voidedAt: now,
      voidReason: input.reason,
      voidedBy: ctx.actorUserId,
      version: purchase.version + 1,
      updatedAt: now,
    });
  }

  // What it took off the supplier's account, they are owed again.
  if (s.credited > 0 && s.partyId)
    await adjustParty(
      db,
      ctx,
      "supplier",
      s.partyId,
      s.credited,
      {
        type: "return_settlement_void",
        id: s.id,
        ledgerId: settlementIds.voidLedger(s.id),
        note: s.refNo,
      },
      now,
    );
  await db.returns.update(s.id, {
    status: "voided",
    voidedAt: now,
    voidReason: input.reason,
    voidedBy: ctx.actorUserId,
    version: s.version + 1,
    updatedAt: now,
  });
  return {
    ...input,
    returnId: s.returnId,
    supplierId: s.partyId,
    credited: s.credited,
    cashBack: s.cashBack,
    lines,
  };
}
