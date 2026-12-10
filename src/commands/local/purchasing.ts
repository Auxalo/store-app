import type { StoreDB } from "@/db/local/db";
import { divRound } from "@/lib/money";
import { lineTotal } from "@/lib/qty";
import {
  type ReturnedLine,
  refundAmounts,
  resolveSplit,
  returnedQuantities,
  returnLineBase,
  returnLinesProblem,
  returnSplit,
} from "@/lib/refund";
import { qtyByProduct, saleIdOfPayment } from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import { purchaseTotals } from "@/schemas/purchase";
import { returnTotal } from "@/schemas/return";
import type { CommandInput, CommandPayload } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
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
async function liveProductIds(db: StoreDB, productIds: Iterable<string>) {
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
  input: CommandInput<"purchase.create">,
  now: string,
): Promise<CommandPayload<"purchase.create">> {
  if (await db.purchases.get(input.id))
    throw new AlreadyExistsError("purchase");
  const purchaseNo = await nextDocNo(db, ctx.deviceId, now, "P");
  const totals = purchaseTotals(input.lines, input.discount, input.paid);
  // Paid beyond the total can stay on the supplier's account: never more than that extra.
  const supplierHere = input.supplierId
    ? await db.suppliers.get(input.supplierId)
    : undefined;
  const toAccount =
    supplierHere && !supplierHere.deletedAt
      ? Math.min(input.toAccount, Math.max(0, input.paid - totals.paid))
      : 0;
  const live = await liveProductIds(
    db,
    input.lines.map((l) => l.productId),
  );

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
      createdAt: now,
    })),
  );
  await db.stockMovements.bulkAdd(
    input.lines.flatMap((line, index) =>
      live.has(line.productId)
        ? [
            {
              id: `${input.id}:m${index}`,
              storeId: ctx.storeId,
              productId: line.productId,
              type: "purchase" as const,
              qtyDelta: line.qty,
              note: purchaseNo,
              refType: "purchase",
              refId: input.id,
              createdAt: now,
              createdBy: ctx.actorUserId,
              deviceId: ctx.deviceId,
            },
          ]
        : [],
    ),
  );
  const lastCost = new Map(
    input.lines
      .filter((l) => l.unitCost > 0)
      .map((l) => [l.productId, l.unitCost]),
  );
  for (const [productId, qty] of qtyByProduct(input.lines)) {
    if (!live.has(productId)) continue;
    const product = await db.products.get(productId);
    if (!product) continue;
    await db.products.update(productId, {
      stock: product.stock + qty,
      ...(input.updateCosts
        ? { purchasePrice: lastCost.get(productId) ?? product.purchasePrice }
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
  return { ...input, toAccount, purchaseNo };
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

export async function saleReturnCreate(
  db: StoreDB,
  ctx: LocalContext,
  rawInput: CommandInput<"saleReturn.create">,
  now: string,
): Promise<CommandPayload<"saleReturn.create">> {
  if (await db.returns.get(rawInput.id)) throw new AlreadyExistsError("return");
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
  const input = {
    ...rawInput,
    lines: rawInput.lines.map((l, i) => ({
      ...inBaseUnits(l, items[l.itemIndex]?.factor),
      amount: amounts[i],
      // Per one of the unit it came back in (per tablet, when tablets of a strip come back).
      unitPrice: divRound(amounts[i] * 1000, l.qty),
    })),
  };

  const returnNo = await nextDocNo(db, ctx.deviceId, now, "R");
  const total = returnTotal(input.lines);
  // Part comes off what the customer owes (or stays as their credit), the rest is handed back.
  const split = resolveSplit(total, rawInput, !!sale.customerId);

  if (input.restock) {
    const live = await liveProductIds(
      db,
      input.lines.map((l) => l.productId),
    );
    await db.stockMovements.bulkAdd(
      input.lines.flatMap((line, index) =>
        live.has(line.productId)
          ? [
              {
                id: `${input.id}:m${index}`,
                storeId: ctx.storeId,
                productId: line.productId,
                type: "sale_return" as const,
                qtyDelta: saleReturnBase(line),
                note: returnNo,
                refType: "sale_return",
                refId: input.id,
                createdAt: now,
                createdBy: ctx.actorUserId,
                deviceId: ctx.deviceId,
              },
            ]
          : [],
      ),
    );
    const back = qtyByProduct(
      input.lines.map((l) => ({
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
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: split.credited > 0 ? "credit" : "cash",
    restock: input.restock,
    notes: input.notes,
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
  input: CommandInput<"purchaseReturn.create">,
  now: string,
): Promise<CommandPayload<"purchaseReturn.create">> {
  if (await db.returns.get(input.id)) throw new AlreadyExistsError("return");
  const purchase = await db.purchases.get(input.purchaseId);
  if (!purchase || purchase.status === "voided")
    throw new NotFoundError("purchase");
  if (
    input.cashBack === undefined &&
    input.settlement === "credit" &&
    !purchase.supplierId
  )
    throw new Error("NO_SUPPLIER");

  const items = (
    await db.purchaseItems.where("purchaseId").equals(purchase.id).toArray()
  ).sort((a, b) => Number(a.id.split(":i")[1]) - Number(b.id.split(":i")[1]));
  checkReturnLines(
    items,
    await alreadyReturned(db, "purchase", purchase.id),
    input.lines,
  );

  const returnNo = await nextDocNo(db, ctx.deviceId, now, "PR");
  const total = returnTotal(input.lines);
  const split = resolveSplit(total, input, !!purchase.supplierId);
  const live = await liveProductIds(
    db,
    input.lines.map((l) => l.productId),
  );

  await db.stockMovements.bulkAdd(
    input.lines.flatMap((line, index) =>
      live.has(line.productId)
        ? [
            {
              id: `${input.id}:m${index}`,
              storeId: ctx.storeId,
              productId: line.productId,
              type: "purchase_return" as const,
              qtyDelta: -line.qty,
              note: returnNo,
              refType: "purchase_return",
              refId: input.id,
              createdAt: now,
              createdBy: ctx.actorUserId,
              deviceId: ctx.deviceId,
            },
          ]
        : [],
    ),
  );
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
      unitAmount: l.unitCost,
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: split.credited > 0 ? "credit" : "cash",
    restock: false,
    notes: input.notes,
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
    supplierId: purchase.supplierId,
  };
}

/** The movements a sale, purchase or return made itself (`<id>:m<n>`), never its reversals. */
async function ownMovements(db: StoreDB, id: string) {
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

/** Reverses movements (each `<id>:m<n>` gets a `<id>:vm<n>`) and moves stock back. */
async function reverseMovements(
  db: StoreDB,
  ctx: LocalContext,
  id: string,
  made: Array<{
    id: string;
    productId: string;
    type: string;
    qtyDelta: number;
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
  await db.stockMovements.bulkAdd(
    undo.map((m) => ({
      id: `${id}:v${m.id.slice(id.length + 1)}`,
      storeId: ctx.storeId,
      productId: m.productId,
      type: m.type as never,
      qtyDelta: -m.qtyDelta,
      note,
      refType,
      refId: id,
      createdAt: now,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
    })),
  );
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
  return [...deltas].map(([productId, delta]) => ({
    productId,
    qty: -delta,
  }));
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
  if (!ret) throw new NotFoundError("return");
  if (ret.status === "voided") throw new AlreadyExistsError("void");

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
  const returns = await db.returns
    .where("refId")
    .equals(purchase.id)
    .filter((r) => r.kind === "purchase" && r.status !== "voided")
    .toArray();
  if (returns.length > 0) throw new ConflictError("HAS_RETURNS");

  const stock = await reverseMovements(
    db,
    ctx,
    purchase.id,
    await ownMovements(db, purchase.id),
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
    lines: stock.map((s) => ({ productId: s.productId, qty: s.qty })),
  };
}
