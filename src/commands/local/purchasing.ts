import type { StoreDB } from "@/db/local/db";
import {
  purchasePriceChanges,
  purchaseStockIn,
} from "@/db/local/purchase-effects";
import { batchesByProducts } from "@/db/local/queries/batches";
import { settlementsOf } from "@/db/local/queries/returns";
import type { Batch, Product } from "@/db/local/types";
import {
  costAtPrice,
  OLD_STOCK_RECEIVED,
  poolQty,
  quarantineBatchId,
  resolveBatchId,
} from "@/lib/batches";
import { companyReturnState, isSettlementDoc } from "@/lib/company-returns";
import { NO_EXPIRY } from "@/lib/expiry";
import { divRound } from "@/lib/money";
import { mrpOf } from "@/lib/packs";
import {
  landedCosts,
  landedLineFlags,
  purchaseLineBase,
  purchaseReturnValue,
} from "@/lib/purchase-math";
import { lineTotal } from "@/lib/qty";
import {
  defaultReturnBatches,
  type ReturnedLine,
  type ReturnedPart,
  refundAmounts,
  resolveSplit,
  returnBatchesProblem,
  returnedQuantities,
  returnLineBase,
  returnLinesProblem,
  returnSplit,
  type SoldAllocation,
} from "@/lib/refund";
import { qtyByProduct, saleIdOfPayment } from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import type { StockMovementType } from "@/schemas/product";
import { purchaseTotals } from "@/schemas/purchase";
import { returnTotal } from "@/schemas/return";
import type { CommandInput, CommandPayload } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
import {
  addMovements,
  checkBatchId,
  costMove,
  ensureBatch,
  expectedBatchId,
  type MovementSpec,
  oldStockBatchId,
} from "./batches";
import {
  companyFields,
  companyReturnCreate,
  settlementOf,
} from "./company-returns";
import { noInvoiceReturn } from "./counter-returns";
import type { LocalContext } from "./registry";
import { nextDocNo } from "./sales";

const supplierFields = (s: object) =>
  derivedSearchFields("suppliers", s as Record<string, unknown>);

export async function supplierCreate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"supplier.create">,
  now: string,
) {
  if (await db.suppliers.get(input.id))
    throw new AlreadyExistsError("supplier");
  await db.suppliers.add({
    ...input,
    balance: 0,
    storeId: ctx.storeId,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
    ...supplierFields(input),
  });
  return input;
}

export async function supplierUpdate(
  db: StoreDB,
  input: CommandInput<"supplier.update">,
  now: string,
) {
  const doc = await db.suppliers.get(input.id);
  if (!doc || doc.deletedAt) throw new NotFoundError("supplier");
  await db.suppliers.update(input.id, {
    ...input.changes,
    ...supplierFields({ ...doc, ...input.changes }),
    version: doc.version + 1,
    updatedAt: now,
  });
  return { ...input, baseVersion: doc.version };
}

export async function supplierDelete(
  db: StoreDB,
  input: CommandInput<"supplier.delete">,
  now: string,
) {
  const doc = await db.suppliers.get(input.id);
  if (!doc || doc.deletedAt) throw new NotFoundError("supplier");
  if (doc.balance !== 0) throw new Error("HAS_BALANCE");
  await db.suppliers.update(input.id, {
    deletedAt: now,
    version: doc.version + 1,
    updatedAt: now,
  });
  return { ...input, baseVersion: doc.version };
}

type PartyKind = "customer" | "supplier";

/**
 * Moves a customer's (money they owe us) or supplier's (money we owe them) balance and writes the
 * matching ledger entry. Positive `delta` increases what is owed. Returns the party, or null if it
 * no longer exists on this device (then nothing is written).
 */
export async function adjustParty(
  db: StoreDB,
  ctx: LocalContext,
  kind: PartyKind,
  partyId: string,
  delta: number,
  ref: { type: string; id: string; ledgerId: string; note: string },
  now: string,
) {
  const table = kind === "customer" ? db.customers : db.suppliers;
  const party = await table.get(partyId);
  if (!party || party.deletedAt) return null;
  await table.update(partyId, {
    balance: party.balance + delta,
    version: party.version + 1,
    updatedAt: now,
  } as never);
  await db.ledgerEntries.add({
    id: ref.ledgerId,
    storeId: ctx.storeId,
    partyType: kind,
    partyId,
    amountDelta: delta,
    refType: ref.type,
    refId: ref.id,
    note: ref.note,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  });
  return party;
}

/** Stock moves on this device for the products that still exist; returns which ones those are. */
export async function liveProductIds(
  db: StoreDB,
  productIds: Iterable<string>,
) {
  const live = new Set<string>();
  for (const id of new Set(productIds)) {
    const product = await db.products.get(id);
    if (product && !product.deletedAt) live.add(id);
  }
  return live;
}

export async function purchaseCreate(
  db: StoreDB,
  ctx: LocalContext,
  rawInput: CommandInput<"purchase.create">,
  now: string,
): Promise<CommandPayload<"purchase.create">> {
  if (await db.purchases.get(rawInput.id))
    throw new AlreadyExistsError("purchase");
  const purchaseNo = await nextDocNo(db, ctx.deviceId, now, "P");
  // Phase 3 (plan §7.1): VAT / transport on the invoice, the credit days' due date and the
  // cross-product bonus toggle. Absent on every older and every grocery purchase: 0, none, off.
  const extraCost = rawInput.extraCost ?? 0;
  const landedOptions = { moveBonusValue: rawInput.moveBonusValue === true };
  const totals = purchaseTotals(
    rawInput.lines,
    rawInput.discount,
    rawInput.paid,
    extraCost,
  );
  // What each line really cost after every discount (and with its share of the extra cost): what
  // it adds to its batch's cost.
  const landed = landedCosts(
    rawInput.lines,
    rawInput.discount,
    extraCost,
    landedOptions,
  );
  // Paid beyond the total can stay on the supplier's account: never more than that extra.
  const supplierHere = rawInput.supplierId
    ? await db.suppliers.get(rawInput.supplierId)
    : undefined;
  const toAccount =
    supplierHere && !supplierHere.deletedAt
      ? Math.min(rawInput.toAccount, Math.max(0, rawInput.paid - totals.paid))
      : 0;
  const products = new Map<string, Product>();
  for (const id of new Set(rawInput.lines.map((l) => l.productId))) {
    const product = await db.products.get(id);
    if (product && !product.deletedAt) products.set(id, product);
  }
  const live = new Set(products.keys());

  // The batch each line comes into: worked out from its batch no. and expiry for a product that
  // keeps batches; none for any other product (its stock stays in the pool, as always).
  const input = {
    ...rawInput,
    lines: rawInput.lines.map((line) => {
      const product = products.get(line.productId);
      const expiry = line.expiry;
      if (!product?.trackBatch || expiry === null)
        return line.batchId === null ? line : { ...line, batchId: null };
      const identity = { batchNo: line.batchNo, expiry };
      const batchId =
        line.batchId ?? expectedBatchId(ctx.storeId, product.id, identity);
      checkBatchId(ctx.storeId, product.id, { ...identity, batchId });
      return { ...line, batchId };
    }),
  };

  const pools = await poolConversions(db, ctx, input, products);
  const specs: MovementSpec[] = [];
  for (const pool of pools) {
    const product = products.get(pool.productId) as Product;
    const at = input.lines.findIndex((l) => l.productId === pool.productId);
    await ensureBatch(
      db,
      ctx,
      product.id,
      {
        batchId: pool.batchId,
        batchNo: "",
        expiry: NO_EXPIRY,
        mrp: pool.mrp,
        mrpPer: pool.mrpPer,
        receivedAt: OLD_STOCK_RECEIVED,
      },
      now,
    );
    const common = {
      productId: product.id,
      type: "transfer" as const,
      note: purchaseNo,
      refType: "purchase",
      refId: input.id,
    };
    specs.push(
      { ...common, id: `${input.id}:m${at}.0`, qtyDelta: -pool.qty },
      {
        ...common,
        id: `${input.id}:m${at}.1`,
        qtyDelta: pool.qty,
        batchId: pool.batchId,
        // At the product's purchase price, as the server does (none when it has none).
        costDelta: costAtPrice(product.purchasePrice, pool.qty),
      },
    );
  }

  for (const line of input.lines) {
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
        supplierId: input.supplierId,
        firstPurchaseId: input.id,
        receivedAt: input.date,
      },
      now,
    );
  }

  // Which lines keep their landed cost: packs, free goods and batches, and every line whose cost
  // was moved by an extra cost or a cross-product bonus (the same rule as the server).
  const landedLine = landedLineFlags(input.lines, extraCost, landedOptions);
  await db.purchaseItems.bulkAdd(
    input.lines.map((line, index) => ({
      id: `${input.id}:i${index}`,
      purchaseId: input.id,
      productId: line.productId,
      productName: line.productName,
      productNameBn: line.productNameBn,
      unit: line.unit,
      qty: line.qty,
      unitCost: line.unitCost,
      discount: line.discount,
      lineTotal: Math.max(
        0,
        lineTotal(line.unitCost, line.qty) - line.discount,
      ),
      ...(landedLine[index]
        ? {
            ...(line.factor !== 1 ? { factor: line.factor } : {}),
            ...(line.freeQty > 0 ? { freeQty: line.freeQty } : {}),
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
            ...(line.bonusForLine !== null && line.bonusForLine !== undefined
              ? { bonusForLine: line.bonusForLine }
              : {}),
            landed: landed[index],
          }
        : {}),
      createdAt: now,
    })),
  );
  specs.push(
    ...input.lines.flatMap((line, index): MovementSpec[] =>
      live.has(line.productId)
        ? [
            {
              id: `${input.id}:m${index}`,
              productId: line.productId,
              type: "purchase",
              // Paid and free, in base units (a box of 30 tablets brings 30).
              qtyDelta: purchaseLineBase(line),
              note: purchaseNo,
              refType: "purchase",
              refId: input.id,
              batchId: line.batchId,
              costDelta: line.batchId !== null ? landed[index] : undefined,
            },
          ]
        : [],
    ),
  );
  await addMovements(db, ctx, specs, now);

  // The product's purchase price (and printed MRP) become what this purchase says, from its last
  // line of the product that was paid for.
  const costs = purchasePriceChanges(
    input.lines,
    input.discount,
    extraCost,
    landedOptions,
  );
  const stockIn = purchaseStockIn(input.lines);
  for (const [productId, qty] of stockIn) {
    if (!live.has(productId)) continue;
    const product = await db.products.get(productId);
    if (!product) continue;
    const changes = input.updateCosts ? (costs.get(productId) ?? {}) : {};
    await db.products.update(productId, {
      stock: product.stock + qty,
      ...changes,
      // Its stock has been counted now (a quick-added medicine's first purchase).
      ...(product.stockStatus === "uncounted"
        ? { stockStatus: "tracked" as const }
        : {}),
      version: product.version + 1,
      updatedAt: now,
    });
  }
  if (totals.due > 0 && input.supplierId) {
    await adjustParty(
      db,
      ctx,
      "supplier",
      input.supplierId,
      totals.due,
      {
        type: "purchase",
        id: input.id,
        ledgerId: `${input.id}:l`,
        note: purchaseNo,
      },
      now,
    );
  }

  await db.purchases.add({
    id: input.id,
    storeId: ctx.storeId,
    purchaseNo,
    invoiceRef: input.invoiceRef,
    supplierId: input.supplierId,
    supplierName: input.supplierName,
    date: input.date,
    subtotal: totals.subtotal,
    discount: totals.discount,
    total: totals.total,
    paid: totals.paid,
    due: totals.due,
    paymentMethod: input.paymentMethod,
    notes: input.notes,
    itemCount: input.lines.length,
    ...(pools.length > 0
      ? {
          poolToBatch: pools.map(({ productId, batchId, mrp, mrpPer }) => ({
            productId,
            batchId,
            mrp,
            mrpPer,
          })),
        }
      : {}),
    // Only when given, so a grocery purchase is stored exactly as before.
    ...(extraCost > 0 ? { extraCost } : {}),
    ...(input.dueDate ? { dueDate: input.dueDate } : {}),
    ...(landedOptions.moveBonusValue ? { moveBonusValue: true } : {}),
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
  });
  // The extra kept on the account is an ordinary payment, in the same transaction.
  if (toAccount > 0 && input.supplierId)
    await paymentCreate(
      db,
      ctx,
      "supplier",
      {
        id: `${input.id}:p`,
        partyId: input.supplierId,
        amount: toAccount,
        method: input.paymentMethod,
        note: purchaseNo,
      },
      now,
    );
  return {
    ...input,
    ...(pools.length > 0
      ? {
          poolToBatch: pools.map(({ productId, batchId, mrp, mrpPer }) => ({
            productId,
            batchId,
            mrp,
            mrpPer,
          })),
        }
      : {}),
    toAccount,
    purchaseNo,
  };
}

/**
 * Plan N12: when a purchase raises a product's printed MRP while it still has stock outside any
 * batch (its pool, bought at the old MRP), that stock becomes a "পুরনো স্টক" (old stock) batch at
 * the old MRP, so it keeps selling at the price printed on it, first. The purchase says so
 * (`poolToBatch`); when it does not, it is worked out here. Movements `${id}:m${i}.0` (out of the
 * pool) and `${id}:m${i}.1` (into the batch), `i` the product's first line.
 */
async function poolConversions(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"purchase.create">,
  products: Map<string, Product>,
): Promise<
  Array<{
    productId: string;
    batchId: string;
    mrp: number;
    mrpPer: number;
    qty: number;
  }>
> {
  const asked =
    input.poolToBatch ??
    [...products.values()].flatMap((product) => {
      const old = mrpOf(product);
      if (!product.trackBatch || !old) return [];
      const raised = input.lines.some(
        (l) =>
          l.productId === product.id &&
          !!l.mrp &&
          l.mrp / (l.mrpPer ?? 1) > old.mrp / old.mrpPer,
      );
      return raised
        ? [
            {
              productId: product.id,
              batchId: oldStockBatchId(ctx.storeId, product.id, input.id),
              mrp: old.mrp,
              mrpPer: old.mrpPer,
            },
          ]
        : [];
    });
  const out = [];
  for (const entry of asked) {
    const product = products.get(entry.productId);
    if (!product?.trackBatch) continue;
    if (entry.batchId !== oldStockBatchId(ctx.storeId, product.id, input.id))
      throw new ConflictError("invalidBatch");
    const own = await db.batches
      .where("productId")
      .equals(product.id)
      .toArray();
    const qty = poolQty(product, own);
    if (qty > 0) out.push({ ...entry, qty });
  }
  return out;
}

/** Collecting a due from a customer, or paying a supplier: a payment record plus a ledger entry. */
export async function paymentCreate(
  db: StoreDB,
  ctx: LocalContext,
  kind: PartyKind,
  input: CommandInput<"payment.collect">,
  now: string,
) {
  if (await db.payments.get(input.id)) throw new AlreadyExistsError("payment");
  const party = await adjustParty(
    db,
    ctx,
    kind,
    input.partyId,
    -input.amount,
    {
      type: "payment",
      id: input.id,
      ledgerId: `${input.id}:l`,
      note: input.note,
    },
    now,
  );
  if (!party) throw new NotFoundError(kind);
  await db.payments.add({
    id: input.id,
    storeId: ctx.storeId,
    partyType: kind,
    partyId: input.partyId,
    partyName: party.name,
    amount: input.amount,
    method: input.method,
    note: input.note,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  });
  return input;
}

/**
 * Cancels a payment: the record stays, marked cancelled, and a reversing ledger entry puts the
 * balance back (what they owed before the payment, they owe again).
 */
export async function paymentVoid(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"payment.void">,
  now: string,
): Promise<CommandPayload<"payment.void">> {
  const payment = await db.payments.get(input.id);
  if (!payment) throw new NotFoundError("payment");
  if (payment.status === "voided") throw new AlreadyExistsError("void");
  // Money a sale or purchase kept on the account belongs to it: cancel the sale or purchase first
  // (it takes the payment with it), otherwise the books would disagree.
  const ownerId = saleIdOfPayment(payment.id);
  if (ownerId) {
    if (payment.partyType === "customer") {
      const sale = await db.sales.get(ownerId);
      if (sale && sale.status !== "voided")
        throw new ConflictError("LINKED_TO_SALE");
    } else {
      const purchase = await db.purchases.get(ownerId);
      if (purchase && purchase.status !== "voided")
        throw new ConflictError("LINKED_TO_PURCHASE");
    }
  }
  // The balance goes back when the person is still on the books; a deleted one has nothing to fix.
  await adjustParty(
    db,
    ctx,
    payment.partyType,
    payment.partyId,
    payment.amount,
    {
      type: "payment_void",
      id: payment.id,
      ledgerId: `${payment.id}:vl`,
      note: input.reason,
    },
    now,
  );
  await db.payments.update(payment.id, {
    status: "voided",
    voidReason: input.reason,
    voidedAt: now,
    voidedBy: ctx.actorUserId,
    version: payment.version + 1,
    updatedAt: now,
  });
  return {
    ...input,
    partyType: payment.partyType,
    partyId: payment.partyId,
    amount: payment.amount,
  };
}

/** Records the balance a customer or supplier already had when the shop started using the app. */
export async function openingBalanceCreate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"party.openingBalance">,
  now: string,
) {
  const ledgerId = `${input.id}:l`;
  if (await db.ledgerEntries.get(ledgerId))
    throw new AlreadyExistsError("opening balance");
  const party = await adjustParty(
    db,
    ctx,
    input.partyType,
    input.partyId,
    input.amount,
    { type: "opening", id: input.id, ledgerId, note: input.note },
    now,
  );
  if (!party) throw new NotFoundError(input.partyType);
  return input;
}

export async function expenseCreate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"expense.create">,
  now: string,
) {
  if (await db.expenses.get(input.id)) throw new AlreadyExistsError("expense");
  await db.expenses.add({
    ...input,
    storeId: ctx.storeId,
    status: "active",
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  });
  return input;
}

export async function expenseVoid(
  db: StoreDB,
  input: CommandInput<"expense.void">,
  now: string,
) {
  const expense = await db.expenses.get(input.id);
  if (!expense) throw new NotFoundError("expense");
  if (expense.status === "voided") throw new AlreadyExistsError("void");
  await db.expenses.update(input.id, {
    status: "voided",
    voidReason: input.reason,
    version: expense.version + 1,
    updatedAt: now,
  });
  return input;
}

/**
 * How much of each line of a sale/purchase has already come back, by line position, in milli BASE
 * units (`items`, a sale's lines, give the factor of older returns that do not say; a purchase is
 * always in base units).
 */
async function alreadyReturned(
  db: StoreDB,
  kind: "sale" | "purchase",
  refId: string,
  items?: ArrayLike<{ factor?: number | null }>,
) {
  const returns = (
    await db.returns.where("refId").equals(refId).toArray()
  ).filter((r) => r.kind === kind && r.status !== "voided");
  return returnedQuantities(returns, items);
}

/** Refuses lines that are not on the original, or more of a line than is left to come back. */
function checkReturnLines(
  original: ArrayLike<{ productId: string; qty: number; factor?: number }>,
  returned: Map<number, number>,
  lines: Array<ReturnedLine & { productId: string }>,
) {
  const problem = returnLinesProblem(original, returned, lines);
  if (problem === "INVALID_LINE") throw new NotFoundError("line");
  if (problem) throw new Error(problem);
}

/**
 * A sale return line with its level spelled out. A line of a sale sold in a pack level (or one the
 * person typed in another level) carries `factor` and `qtyBase`, so the server, the overlays and the
 * reports never have to guess; a grocery line (factor 1 throughout) stays exactly as it was.
 */
function inBaseUnits<
  L extends {
    qty: number;
    factor?: number;
    qtyBase?: number;
    itemIndex: number;
  },
>(line: L, itemFactor: number | undefined): L {
  if (line.factor === undefined && line.qtyBase === undefined && !itemFactor)
    return line;
  return {
    ...line,
    factor: line.factor ?? itemFactor ?? 1,
    qtyBase: returnLineBase(line, itemFactor ?? 1),
  };
}

/** Milli base units a (normalised) sale return line puts back. */
const saleReturnBase = (line: {
  qty: number;
  factor?: number;
  qtyBase?: number;
}) => line.qtyBase ?? line.qty * (line.factor ?? 1);

/**
 * Which batches each returned line goes back to. A line of a sale taken from batches names them:
 * as the person chose (checked: batches it was sold from, no more than is still with the customer),
 * or else what is still with the customer, the latest expiry first. Lines of other sales are left
 * as they are.
 */
async function withReturnBatches<
  L extends {
    itemIndex: number;
    qty: number;
    factor?: number;
    qtyBase?: number;
    batches?: Array<{ batchId: string | null; qty: number }>;
  },
>(
  db: StoreDB,
  saleId: string,
  items: ArrayLike<{ factor?: number; batches?: SoldAllocation[] }>,
  lines: L[],
): Promise<L[]> {
  if (!lines.some((l) => items[l.itemIndex]?.batches?.length)) return lines;
  const earlier = (await db.returns.where("refId").equals(saleId).toArray())
    .filter((r) => r.kind === "sale" && r.status !== "voided")
    .flatMap((r) => r.lines);
  // What came back from each line before (and, as this return's lines are taken, with them).
  const returned = new Map<number, ReturnedPart[]>();
  for (const l of earlier) {
    const factor = items[l.itemIndex]?.factor ?? 1;
    const list = returned.get(l.itemIndex) ?? [];
    list.push({ base: returnLineBase(l, factor), batches: l.batches });
    returned.set(l.itemIndex, list);
  }
  return lines.map((line) => {
    const allocations = items[line.itemIndex]?.batches;
    if (!allocations?.length) return line;
    const before = returned.get(line.itemIndex) ?? [];
    const base = saleReturnBase(line);
    let batches = line.batches;
    if (batches) {
      const problem = returnBatchesProblem(allocations, before, [
        { base, batches },
      ]);
      if (problem === "INVALID_BATCH") throw new ConflictError("invalidBatch");
      if (problem) throw new Error(problem);
    } else batches = defaultReturnBatches(allocations, before, base);
    returned.set(line.itemIndex, [...before, { base, batches }]);
    return { ...line, batches };
  });
}

export async function saleReturnCreate(
  db: StoreDB,
  ctx: LocalContext,
  rawInput: CommandInput<"saleReturn.create">,
  now: string,
): Promise<CommandPayload<"saleReturn.create">> {
  if (await db.returns.get(rawInput.id)) throw new AlreadyExistsError("return");
  // Bought elsewhere (plan §9.1, Phase 4): no sale to check it against.
  if (rawInput.noInvoice) return noInvoiceReturn(db, ctx, rawInput, now);
  if (rawInput.saleId === undefined) throw new NotFoundError("sale");
  const sale = await db.sales.get(rawInput.saleId);
  if (!sale || sale.status === "voided") throw new NotFoundError("sale");
  if (
    rawInput.cashBack === undefined &&
    rawInput.settlement === "credit" &&
    !sale.customerId
  )
    throw new Error("NO_CUSTOMER");

  const items = (
    await db.saleItems.where("saleId").equals(sale.id).toArray()
  ).sort((a, b) => Number(a.id.split(":i")[1]) - Number(b.id.split(":i")[1]));
  // Counted in base units: 4 tablets of a strip line are checked against the strip's 10.
  const returned = await alreadyReturned(db, "sale", sale.id, items);
  checkReturnLines(items, returned, rawInput.lines);

  // What goes back is what the customer really paid for the goods (see src/lib/refund.ts), the
  // bill's cash rounding included: the same rule the server applies, so both show the same amount.
  const amounts = refundAmounts(
    items,
    sale.discount,
    returned,
    rawInput.lines,
    sale.taxInclusive === false,
    sale.rounding ?? 0,
  );
  const lines = rawInput.lines.map((l, i) => ({
    ...inBaseUnits(l, items[l.itemIndex]?.factor),
    amount: amounts[i],
    // Per one of the unit it came back in (per tablet, when tablets of a strip come back).
    unitPrice: divRound(amounts[i] * 1000, l.qty),
  }));
  const input = {
    ...rawInput,
    lines: await withReturnBatches(db, sale.id, items, lines),
  };

  const returnNo = await nextDocNo(db, ctx.deviceId, now, "R");
  const total = returnTotal(input.lines);
  // Part comes off what the customer owes (or stays as their credit), the rest is handed back.
  const split = resolveSplit(total, rawInput, !!sale.customerId);

  // Each line goes back on the shelf unless it says not to (a blister opened, damaged): to the
  // batches it was sold from. A line that is not put back writes no movement.
  const restocked = input.lines.filter((l) => l.restock ?? input.restock);
  if (restocked.length > 0) {
    const live = await liveProductIds(
      db,
      restocked.map((l) => l.productId),
    );
    const byId = new Map<string, Batch>();
    for (const list of (
      await batchesByProducts(
        db,
        restocked.filter((l) => l.batches?.length).map((l) => l.productId),
      )
    ).values())
      for (const b of list) byId.set(b.id, b);
    await addMovements(
      db,
      ctx,
      input.lines.flatMap((line, index): MovementSpec[] => {
        if (!(line.restock ?? input.restock) || !live.has(line.productId))
          return [];
        const common = {
          productId: line.productId,
          type: "sale_return" as const,
          note: returnNo,
          refType: "sale_return",
          refId: input.id,
        };
        if (line.batches?.length)
          return line.batches.map((part, k, all) => ({
            ...common,
            id:
              all.length > 1
                ? `${input.id}:m${index}.${k}`
                : `${input.id}:m${index}`,
            qtyDelta: part.qty,
            // (A batch merged since: the one that holds its stock now.)
            batchId:
              part.batchId === null ? null : resolveBatchId(part.batchId, byId),
          }));
        return [
          {
            ...common,
            id: `${input.id}:m${index}`,
            qtyDelta: saleReturnBase(line),
          },
        ];
      }),
      now,
    );
    const back = qtyByProduct(
      restocked.map((l) => ({
        productId: l.productId,
        qty: saleReturnBase(l),
      })),
    );
    for (const [productId, qty] of back) {
      if (!live.has(productId)) continue;
      const product = await db.products.get(productId);
      if (product)
        await db.products.update(productId, {
          stock: product.stock + qty,
          version: product.version + 1,
          updatedAt: now,
        });
    }
  }
  if (split.credited > 0 && sale.customerId) {
    await adjustParty(
      db,
      ctx,
      "customer",
      sale.customerId,
      -split.credited,
      {
        type: "sale_return",
        id: input.id,
        ledgerId: `${input.id}:l`,
        note: returnNo,
      },
      now,
    );
  }

  await db.returns.add({
    id: input.id,
    storeId: ctx.storeId,
    kind: "sale",
    returnNo,
    refId: sale.id,
    refNo: sale.invoiceNo,
    partyId: sale.customerId,
    partyName: sale.customerName,
    lines: input.lines.map((l) => ({
      itemIndex: l.itemIndex,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      ...(l.factor !== undefined ? { factor: l.factor } : {}),
      ...(l.qtyBase !== undefined ? { qtyBase: l.qtyBase } : {}),
      unitAmount: l.unitPrice,
      amount: l.amount,
      ...(l.batches ? { batches: l.batches } : {}),
      ...(l.restock !== undefined ? { restock: l.restock } : {}),
      ...(l.discardReason ? { discardReason: l.discardReason } : {}),
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: split.credited > 0 ? "credit" : "cash",
    restock: input.restock,
    notes: input.notes,
    // An exchange (plan §8.7): the new sale made with it.
    ...(input.exchangeSaleId ? { exchangeSaleId: input.exchangeSaleId } : {}),
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  });
  return {
    ...input,
    cashBack: split.cashBack,
    settlement: split.credited > 0 ? "credit" : "cash",
    returnNo,
    customerId: sale.customerId,
  };
}

export async function purchaseReturnCreate(
  db: StoreDB,
  ctx: LocalContext,
  rawInput: CommandInput<"purchaseReturn.create">,
  now: string,
): Promise<CommandPayload<"purchaseReturn.create">> {
  if (await db.returns.get(rawInput.id)) throw new AlreadyExistsError("return");
  // A company return made from the builder (plan §9.3, Phase 4): no purchase to price it from.
  if (rawInput.purchaseId === undefined)
    return companyReturnCreate(db, ctx, rawInput, now);
  const purchase = await db.purchases.get(rawInput.purchaseId);
  if (!purchase || purchase.status === "voided")
    throw new NotFoundError("purchase");
  if (
    rawInput.cashBack === undefined &&
    rawInput.settlement === "credit" &&
    !purchase.supplierId
  )
    throw new Error("NO_SUPPLIER");

  const items = (
    await db.purchaseItems.where("purchaseId").equals(purchase.id).toArray()
  ).sort((a, b) => Number(a.id.split(":i")[1]) - Number(b.id.split(":i")[1]));
  // Counted in base units, free goods included: a box of the "10 + 1" can go back.
  const bought = items.map((i) => ({
    productId: i.productId,
    qty: i.qty + (i.freeQty ?? 0),
    factor: i.factor,
  }));
  const returnedBefore = await alreadyReturned(
    db,
    "purchase",
    purchase.id,
    bought,
  );
  checkReturnLines(bought, returnedBefore, rawInput.lines);

  // A line of a pack, free goods or a batch: it leaves its batch in base units, worth its share of
  // what the line really cost (see purchaseReturnValue). A plain line is kept as it always was.
  // (Its batch is the purchased line's, whatever is asked, except that batch's quarantine twin, where
  // expired goods wait for the company's rep: they leave from there. Same rule as the server.)
  const takenNow = new Map<number, number>();
  const input = {
    ...rawInput,
    lines: rawInput.lines.map((line) => {
      const item = items[line.itemIndex];
      const factor = line.factor ?? item.factor;
      if (
        factor === undefined &&
        line.qtyBase === undefined &&
        item.landed === undefined &&
        !item.batchId
      )
        return line;
      const qtyBase = line.qtyBase ?? line.qty * (factor ?? 1);
      const before =
        (returnedBefore.get(line.itemIndex) ?? 0) +
        (takenNow.get(line.itemIndex) ?? 0);
      takenNow.set(
        line.itemIndex,
        (takenNow.get(line.itemIndex) ?? 0) + qtyBase,
      );
      const amount =
        item.landed !== undefined
          ? purchaseReturnValue(
              item.landed,
              purchaseLineBase(item),
              before,
              qtyBase,
            )
          : undefined;
      return {
        ...line,
        factor: factor ?? 1,
        qtyBase,
        batchId:
          item.batchId &&
          line.batchId ===
            quarantineBatchId(ctx.storeId, item.productId, item.batchId)
            ? line.batchId
            : (item.batchId ?? null),
        ...(amount !== undefined
          ? { amount, unitCost: divRound(amount * 1000, line.qty) }
          : {}),
      };
    }),
  };

  const returnNo = await nextDocNo(db, ctx.deviceId, now, "PR");
  const total = returnTotal(input.lines);
  // ("later": no money now; it comes with its settlements.)
  const split = resolveSplit(total, input, !!purchase.supplierId);
  const settlement = settlementOf(input.settlement, split);
  const live = await liveProductIds(
    db,
    input.lines.map((l) => l.productId),
  );
  const products = new Map<string, Product>();
  for (const id of live) {
    const product = await db.products.get(id);
    if (product) products.set(id, product);
  }

  // Out of its batch (a batch merged since: the one that holds it now), taking the value it goes
  // back at (its share of the line's landed cost) out of the batch's cost.
  const byId = new Map<string, Batch>();
  for (const list of (
    await batchesByProducts(
      db,
      input.lines.filter((l) => l.batchId).map((l) => l.productId),
    )
  ).values())
    for (const b of list) byId.set(b.id, b);
  const specs: MovementSpec[] = [];
  for (const [index, line] of input.lines.entries()) {
    const product = products.get(line.productId);
    if (!product) continue;
    const qtyBase = line.qtyBase ?? line.qty;
    const batch = line.batchId
      ? byId.get(resolveBatchId(line.batchId, byId))
      : undefined;
    specs.push({
      id: `${input.id}:m${index}`,
      productId: line.productId,
      type: "purchase_return",
      qtyDelta: -qtyBase,
      note: returnNo,
      refType: "purchase_return",
      refId: input.id,
      batchId: batch?.id ?? null,
      // (Its value leaves the batch with it, like on the server; a line without one: the
      // batch's average.)
      costDelta: batch
        ? "amount" in line && typeof line.amount === "number"
          ? -line.amount
          : costMove(batch, product.purchasePrice, -qtyBase)
        : undefined,
    });
  }
  await addMovements(db, ctx, specs, now);
  for (const [productId, qty] of qtyByProduct(input.lines)) {
    if (!live.has(productId)) continue;
    const product = await db.products.get(productId);
    if (product)
      await db.products.update(productId, {
        stock: product.stock - qty,
        version: product.version + 1,
        updatedAt: now,
      });
  }
  if (split.credited > 0 && purchase.supplierId) {
    await adjustParty(
      db,
      ctx,
      "supplier",
      purchase.supplierId,
      -split.credited,
      {
        type: "purchase_return",
        id: input.id,
        ledgerId: `${input.id}:l`,
        note: returnNo,
      },
      now,
    );
  }

  await db.returns.add({
    id: input.id,
    storeId: ctx.storeId,
    kind: "purchase",
    returnNo,
    refId: purchase.id,
    refNo: purchase.purchaseNo,
    partyId: purchase.supplierId,
    partyName: purchase.supplierName,
    lines: input.lines.map((l) => ({
      itemIndex: l.itemIndex,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      ...(l.factor !== undefined ? { factor: l.factor } : {}),
      ...(l.qtyBase !== undefined ? { qtyBase: l.qtyBase } : {}),
      ...(l.batchId ? { batchId: l.batchId } : {}),
      ...(l.amount !== undefined ? { amount: l.amount } : {}),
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
    cashBack: split.cashBack,
    settlement,
    returnNo,
    supplierId: purchase.supplierId,
  };
}

/** The movements a sale, purchase or return made itself (`<id>:m<n>`), never its reversals. */
export async function ownMovements(db: StoreDB, id: string) {
  return (
    await db.stockMovements.where("id").startsWith(`${id}:m`).toArray()
  ).sort((a, b) => a.id.localeCompare(b.id));
}

/** Products that still exist (a deleted product's stock is not moved any more). */
async function liveIds(db: StoreDB, ids: string[]) {
  const live = new Set<string>();
  for (const id of new Set(ids)) {
    const product = await db.products.get(id);
    if (product && !product.deletedAt) live.add(id);
  }
  return live;
}

/**
 * Reverses movements (each `<id>:m<n>` gets a `<id>:vm<n>`) and moves stock back: into the same
 * batch (a batch merged since: the one that holds its stock now), with the cost it had moved.
 * Returns what was reversed per product (and per batch, for movements that named one): the stock
 * each had moved (signed) and its cost, which a cancellation's payload carries.
 */
export async function reverseMovements(
  db: StoreDB,
  ctx: LocalContext,
  id: string,
  made: Array<{
    id: string;
    productId: string;
    type: string;
    qtyDelta: number;
    batchId?: string | null;
    costDelta?: number;
  }>,
  refType: string,
  note: string,
  now: string,
) {
  const live = await liveIds(
    db,
    made.map((m) => m.productId),
  );
  const undo = made.filter((m) => live.has(m.productId));
  const byId = new Map<string, Batch>();
  for (const list of (
    await batchesByProducts(
      db,
      undo.filter((m) => m.batchId).map((m) => m.productId),
    )
  ).values())
    for (const b of list) byId.set(b.id, b);
  const specs: MovementSpec[] = undo.map((m) => ({
    id: `${id}:v${m.id.slice(id.length + 1)}`,
    productId: m.productId,
    type: m.type as StockMovementType,
    qtyDelta: -m.qtyDelta,
    note,
    refType,
    refId: id,
    batchId: m.batchId ? resolveBatchId(m.batchId, byId) : null,
    costDelta: m.costDelta !== undefined ? -m.costDelta : undefined,
  }));
  await addMovements(db, ctx, specs, now);
  const deltas = new Map<string, number>();
  for (const m of undo)
    deltas.set(m.productId, (deltas.get(m.productId) ?? 0) - m.qtyDelta);
  for (const [productId, delta] of deltas) {
    const product = await db.products.get(productId);
    if (product)
      await db.products.update(productId, {
        stock: product.stock + delta,
        version: product.version + 1,
        updatedAt: now,
      });
  }
  // Per product, and per batch where a movement named one (a grocery return: one per product).
  const entries = new Map<
    string,
    { productId: string; qty: number; batchId?: string; costDelta?: number }
  >();
  for (const m of undo) {
    const key = `${m.productId}|${m.batchId ?? ""}`;
    const entry = entries.get(key) ?? {
      productId: m.productId,
      qty: 0,
      ...(m.batchId ? { batchId: m.batchId } : {}),
    };
    entry.qty += m.qtyDelta;
    if (m.batchId && m.costDelta !== undefined)
      entry.costDelta = (entry.costDelta ?? 0) + m.costDelta;
    entries.set(key, entry);
  }
  return [...entries.values()];
}

/**
 * Cancels a return made by mistake: its stock movements are reversed, what it took off a balance
 * (or kept as credit) goes back, and it is marked cancelled. Its cash back counts back on the day it
 * is cancelled (src/reports/cash.ts).
 */
export async function returnVoid(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"return.void">,
  now: string,
): Promise<CommandPayload<"return.void">> {
  const ret = await db.returns.get(input.id);
  // (A settlement is cancelled with purchaseReturn.settleVoid, never as a return.)
  if (!ret || isSettlementDoc(ret)) throw new NotFoundError("return");
  if (ret.status === "voided") throw new AlreadyExistsError("void");
  // A company return that has settlements is fixed by cancelling them first (plan §9.3).
  if (ret.kind === "purchase" && ret.settlement === "later") {
    const state = companyReturnState(ret, await settlementsOf(db, ret.id));
    if (state.activeSettlements > 0) throw new ConflictError("HAS_SETTLEMENTS");
  }

  const stock = await reverseMovements(
    db,
    ctx,
    ret.id,
    await ownMovements(db, ret.id),
    "return_void",
    ret.returnNo,
    now,
  );
  const { credited } = returnSplit(ret);
  if (credited > 0 && ret.partyId)
    await adjustParty(
      db,
      ctx,
      ret.kind === "sale" ? "customer" : "supplier",
      ret.partyId,
      credited,
      {
        type: "return_void",
        id: ret.id,
        ledgerId: `${ret.id}:vl`,
        note: ret.returnNo,
      },
      now,
    );
  await db.returns.update(ret.id, {
    status: "voided",
    voidedAt: now,
    voidReason: input.reason,
    voidedBy: ctx.actorUserId,
    version: ret.version + 1,
    updatedAt: now,
  });
  return {
    ...input,
    kind: ret.kind,
    partyId: ret.partyId,
    credited,
    stock,
  };
}

/**
 * Cancels a purchase entered by mistake: its goods leave stock again, what it put on the supplier's
 * account comes off, the extra kept on their account is cancelled, and the money paid on it counts
 * back on the day it is cancelled. Refused while it has returns that are not cancelled.
 */
export async function purchaseVoid(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"purchase.void">,
  now: string,
): Promise<CommandPayload<"purchase.void">> {
  const purchase = await db.purchases.get(input.purchaseId);
  if (!purchase) throw new NotFoundError("purchase");
  if (purchase.status === "voided") throw new AlreadyExistsError("void");
  // Goods a company gave for a return: cancelled with their settlement (purchaseReturn.settleVoid).
  if (purchase.replacementFor) throw new ConflictError("REPLACEMENT_PURCHASE");
  const returns = await db.returns
    .where("refId")
    .equals(purchase.id)
    .filter((r) => r.kind === "purchase" && r.status !== "voided")
    .toArray();
  if (returns.length > 0) throw new ConflictError("HAS_RETURNS");

  // (Its pool turned into an old-stock batch stays so: that stock was on the shelf before.)
  const stock = await reverseMovements(
    db,
    ctx,
    purchase.id,
    (await ownMovements(db, purchase.id)).filter((m) => m.type !== "transfer"),
    "purchase_void",
    purchase.purchaseNo,
    now,
  );
  if (purchase.due > 0 && purchase.supplierId)
    await adjustParty(
      db,
      ctx,
      "supplier",
      purchase.supplierId,
      -purchase.due,
      {
        type: "purchase_void",
        id: purchase.id,
        ledgerId: `${purchase.id}:vl`,
        note: purchase.purchaseNo,
      },
      now,
    );
  await db.purchases.update(purchase.id, {
    status: "voided",
    voidedAt: now,
    voidReason: input.reason,
    voidedBy: ctx.actorUserId,
    version: purchase.version + 1,
    updatedAt: now,
  });
  // The extra kept on the supplier's account goes with it (the purchase is cancelled now).
  let paymentAmount = 0;
  const linked = await db.payments.get(`${purchase.id}:p`);
  if (linked && linked.status !== "voided") {
    await paymentVoid(db, ctx, { id: linked.id, reason: input.reason }, now);
    paymentAmount = linked.amount;
  }
  return {
    ...input,
    supplierId: purchase.supplierId,
    due: purchase.due,
    paymentAmount,
    lines: stock.filter((s) => s.qty > 0),
  };
}
