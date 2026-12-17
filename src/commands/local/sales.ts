import { can } from "@/auth/permissions";
import type { StoreDB } from "@/db/local/db";
import { getMeta, setMeta } from "@/db/local/meta";
import { batchesByProducts, shopToday } from "@/db/local/queries/batches";
import type { Batch, PharmacyProduct, Product } from "@/db/local/types";
import {
  type CatalogFacts,
  counterRuleOf,
  NO_CATALOG_FACTS,
  salePhSnapshot,
} from "@/features/pharmacy/catalog/facts";
import {
  type AllocationPart,
  allocateCart,
  allocationsUnitCost,
  allocCost,
  avgCost,
  type BatchRow,
  batchKey,
  MAX_LINE_ALLOCATIONS,
  resolveBatchId,
} from "@/lib/batches";
import { batchRecalled, pharmacyProductId } from "@/lib/catalog";
import { yearMonth } from "@/lib/doc-number";
import { isExpired } from "@/lib/expiry";
import { aboveMrp, costFor, mrpOf, stockQty } from "@/lib/packs";
import {
  computeTotals,
  lineAmount,
  qtyByProduct,
  saleRecordIds,
} from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import type { CommandInput, CommandPayload } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
import { addMovements, type MovementSpec } from "./batches";
import { NeedsCatalogError } from "./prepare";
import { paymentCreate, paymentVoid } from "./purchasing";
import type { LocalContext } from "./registry";

/**
 * Document numbers look like "A-2610-0042": the device's code, the month, and a counter that only
 * this device uses. Two devices selling offline can therefore never issue the same number, with
 * no coordination. The counter is bumped in the same transaction as the document itself.
 * `prefix` separates other documents ("P" purchases, "R" returns) into their own series.
 */
export async function nextDocNo(
  db: StoreDB,
  deviceId: string,
  now: string,
  prefix = "",
): Promise<string> {
  // Until the server has given this device a short code, use the random end of its id. (The start
  // of a time-ordered id is the same for devices created around the same time, which made their
  // invoice numbers collide.)
  const code =
    (await getMeta(db, "deviceCode")) ??
    deviceId.replaceAll("-", "").slice(-4).toUpperCase();
  const month = yearMonth(now);
  const key = `${prefix}${month}`;
  const counters = (await getMeta(db, "invoiceSeq")) ?? {};
  const seq = (counters[key] ?? 0) + 1;
  await setMeta(db, "invoiceSeq", { ...counters, [key]: seq });
  return `${prefix ? `${prefix}-` : ""}${code}-${month}-${String(seq).padStart(4, "0")}`;
}

export const nextInvoiceNo = (db: StoreDB, deviceId: string, now: string) =>
  nextDocNo(db, deviceId, now);

const customerFields = (c: object) =>
  derivedSearchFields("customers", c as Record<string, unknown>);

export async function customerCreate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"customer.create">,
  now: string,
) {
  if (await db.customers.get(input.id))
    throw new AlreadyExistsError("customer");
  await db.customers.add({
    ...input,
    balance: 0,
    storeId: ctx.storeId,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
    ...customerFields(input),
  });
  return input;
}

export async function customerUpdate(
  db: StoreDB,
  input: CommandInput<"customer.update">,
  now: string,
) {
  const doc = await db.customers.get(input.id);
  if (!doc || doc.deletedAt) throw new NotFoundError("customer");
  const next = { ...doc, ...input.changes };
  await db.customers.update(input.id, {
    ...input.changes,
    ...customerFields(next),
    version: doc.version + 1,
    updatedAt: now,
  });
  return { ...input, baseVersion: doc.version };
}

export async function customerDelete(
  db: StoreDB,
  input: CommandInput<"customer.delete">,
  now: string,
) {
  const doc = await db.customers.get(input.id);
  if (!doc || doc.deletedAt) throw new NotFoundError("customer");
  if (doc.balance !== 0) throw new Error("HAS_BALANCE");
  await db.customers.update(input.id, {
    deletedAt: now,
    version: doc.version + 1,
    updatedAt: now,
  });
  return { ...input, baseVersion: doc.version };
}

/** Moves a product's stock and records the movement, if the product still exists on this device. */
async function moveStock(
  db: StoreDB,
  productId: string,
  delta: number,
  now: string,
) {
  const product = await db.products.get(productId);
  if (!product || product.deletedAt) return false;
  await db.products.update(productId, {
    stock: product.stock + delta,
    version: product.version + 1,
    updatedAt: now,
  });
  return true;
}

export async function saleCreate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"sale.create">,
  now: string,
): Promise<CommandPayload<"sale.create">> {
  if (await db.sales.get(input.id)) throw new AlreadyExistsError("sale");

  const invoiceNo = await nextInvoiceNo(db, ctx.deviceId, now);
  // Store credit can only pay what the customer really has paid ahead.
  const payer = input.customerId
    ? await db.customers.get(input.customerId)
    : undefined;
  const credit = payer && !payer.deletedAt ? Math.max(0, -payer.balance) : 0;
  const totals = computeTotals(
    input.lines,
    input.discount,
    input.tendered,
    Math.min(input.creditUsed, credit),
    input.rounding ?? 0,
    input.taxInclusive ?? true,
  );
  // The customer's balance before this sale (for the receipt), and the extra kept on their account:
  // never more than what was handed over beyond the bill.
  const balanceBefore = payer && !payer.deletedAt ? payer.balance : undefined;
  const toAccount =
    payer && !payer.deletedAt
      ? Math.min(input.toAccount, Math.max(0, input.tendered - totals.paid))
      : 0;

  // Lines: a snapshot of what was sold, and (when the product still exists) the stock leaving.
  const products = new Map<string, Product>();
  for (const productId of new Set(input.lines.map((l) => l.productId))) {
    const product = await db.products.get(productId);
    if (product && !product.deletedAt) products.set(productId, product);
  }
  const live = new Set(products.keys());
  // Medicines: what the catalog says of them now (banned, recalled batches), and the register
  // snapshot each line keeps. Nothing is read for a sale without a medicine.
  const medicines = await medicinesOf(db, products);
  // A medicine, and its catalog facts were not read first: runCommand reads them and runs it again.
  if (medicines.size > 0 && !ctx.catalog) throw new NeedsCatalogError();
  const facts = ctx.catalog ?? NO_CATALOG_FACTS;
  checkCounterRules(input.lines, medicines, facts);
  // A product that keeps batches: each line says which batches its units come from, first expiry
  // first (the counter works it out; worked out here when it did not). Grocery lines are untouched.
  const allocated = await withAllocations(
    db,
    ctx,
    input.lines,
    products,
    recalledBatches(medicines, facts),
  );
  const lines = allocated.lines.map((line) =>
    withPh(
      batchCost(pricedLine(line, products), products, allocated.batches),
      medicines,
      facts,
    ),
  );
  // Never above the printed MRP: the server refuses such a sale, so it is refused here first.
  if (lines.some(aboveMrp)) throw new ConflictError("ABOVE_MRP");
  await db.saleItems.bulkAdd(
    lines.map((line, index) => ({
      id: saleRecordIds.item(input.id, index),
      saleId: input.id,
      productId: line.productId,
      productName: line.productName,
      productNameBn: line.productNameBn,
      unit: line.unit,
      qty: line.qty,
      // Only a line sold in a pack level keeps its factor: every other line reads as factor 1.
      ...(line.factor !== 1 ? { factor: line.factor } : {}),
      ...(line.priceRef ? { priceRef: line.priceRef } : {}),
      ...(line.batches ? { batches: line.batches } : {}),
      listPrice: line.listPrice,
      unitPrice: line.unitPrice,
      unitCost: line.unitCost,
      discount: line.discount,
      lineTotal: lineAmount(line),
      ...(line.taxRate ? { taxRate: line.taxRate, taxName: line.taxName } : {}),
      ...(line.ph ? { ph: line.ph } : {}),
      createdAt: now,
    })),
  );
  await addMovements(
    db,
    ctx,
    lines.flatMap((line, index): MovementSpec[] => {
      if (!live.has(line.productId)) return [];
      const common = {
        productId: line.productId,
        type: "sale" as const,
        note: "",
        refType: "sale",
        refId: input.id,
      };
      // One movement per batch the line was taken from (`:m${i}.${k}` when there are several).
      if (line.batches?.length)
        return line.batches.map((part, k, all) => ({
          ...common,
          id: saleRecordIds.allocMovement(input.id, index, k, all.length),
          qtyDelta: -part.qty,
          batchId: part.batchId,
        }));
      return [
        {
          ...common,
          id: saleRecordIds.movement(input.id, index),
          // Base units (10 tablets for a strip), whatever level the line was sold in.
          qtyDelta: -stockQty(line),
        },
      ];
    }),
    now,
  );
  for (const [productId, qty] of qtyByProduct(lines)) {
    if (live.has(productId)) await moveStock(db, productId, -qty, now);
  }

  // What the customer already owed before this sale (জের), for the receipt.
  const previousDue = input.customerId
    ? Math.max(0, (await db.customers.get(input.customerId))?.balance ?? 0)
    : 0;

  // Whatever was not paid becomes the customer's due, and store credit that paid for it is used
  // up: both move the balance up, and both are one ledger entry.
  const owed = totals.due + totals.creditUsed;
  if (owed > 0 && input.customerId) {
    const customer = await db.customers.get(input.customerId);
    if (customer && !customer.deletedAt) {
      await db.customers.update(customer.id, {
        balance: customer.balance + owed,
        version: customer.version + 1,
        updatedAt: now,
      });
      await db.ledgerEntries.add({
        id: saleRecordIds.ledger(input.id),
        storeId: ctx.storeId,
        partyType: "customer",
        partyId: customer.id,
        amountDelta: owed,
        refType: "sale",
        refId: input.id,
        note: invoiceNo,
        createdAt: now,
        updatedAt: now,
        createdBy: ctx.actorUserId,
        deviceId: ctx.deviceId,
        version: 1,
      });
    }
  }

  // The buyer's phone is kept on the sale, so the sale can be found by it later.
  const buyer = input.customerId
    ? await db.customers.get(input.customerId)
    : undefined;
  const customerPhone = buyer?.phone ?? "";
  await db.sales.add({
    id: input.id,
    storeId: ctx.storeId,
    invoiceNo,
    customerId: input.customerId,
    customerName: input.customerName,
    customerPhone,
    ...derivedSearchFields("sales", {
      invoiceNo,
      customerName: input.customerName,
      customerPhone,
    }),
    subtotal: totals.subtotal,
    discount: totals.discount,
    total: totals.total,
    ...(totals.rounding ? { rounding: totals.rounding } : {}),
    ...(totals.taxes.length > 0
      ? {
          tax: totals.tax,
          taxes: totals.taxes,
          taxInclusive: input.taxInclusive ?? true,
        }
      : {}),
    creditUsed: totals.creditUsed,
    tendered: input.tendered,
    ...(previousDue > 0 ? { previousDue } : {}),
    ...(balanceBefore !== undefined ? { balanceBefore } : {}),
    ...(toAccount > 0 ? { toAccount } : {}),
    paid: totals.paid,
    due: totals.due,
    paymentMethod: input.paymentMethod,
    notes: input.notes,
    status: "active",
    itemCount: input.lines.length,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
  });

  // The extra kept on the account is an ordinary payment, written in the same transaction.
  if (toAccount > 0 && input.customerId)
    await paymentCreate(
      db,
      ctx,
      "customer",
      {
        id: saleRecordIds.payment(input.id),
        partyId: input.customerId,
        amount: toAccount,
        method: input.paymentMethod,
        note: invoiceNo,
      },
      now,
    );

  return {
    ...input,
    lines,
    creditUsed: totals.creditUsed,
    toAccount,
    invoiceNo,
    customerPhone,
  };
}

type SaleLine = CommandInput<"sale.create">["lines"][number];

/** The pharmacy records of the sale's products (none for a grocery sale: one empty lookup). */
async function medicinesOf(
  db: StoreDB,
  products: Map<string, Product>,
): Promise<Map<string, PharmacyProduct>> {
  const out = new Map<string, PharmacyProduct>();
  const tracked = [...products.values()].filter((p) => p.trackBatch);
  if (tracked.length === 0) return out;
  const records = await db.pharmacyProducts.bulkGet(
    tracked.map((p) => pharmacyProductId(p.id)),
  );
  for (const r of records) if (r && !r.deletedAt) out.set(r.productId, r);
  return out;
}

/**
 * A banned medicine is not sold ("নিষিদ্ধ ওষুধ"), unless the owner marked it checked for this
 * catalog version (plan §4.7). Refused as CONFLICT:BANNED_ITEM. (The server never refuses a sale
 * pushed from a device for it; it flags it.)
 */
function checkCounterRules(
  lines: SaleLine[],
  medicines: Map<string, PharmacyProduct>,
  facts: CatalogFacts,
) {
  if (medicines.size === 0) return;
  for (const line of lines) {
    const ph = medicines.get(line.productId);
    if (ph && counterRuleOf(ph, facts) === "banned")
      throw new ConflictError("BANNED_ITEM");
  }
}

/** Per product, the batch keys a recall names (only those batches are blocked). */
function recalledBatches(
  medicines: Map<string, PharmacyProduct>,
  facts: CatalogFacts,
): Map<string, (batch: Pick<Batch, "batchKey">) => boolean> {
  const out = new Map<string, (batch: Pick<Batch, "batchKey">) => boolean>();
  for (const [productId, ph] of medicines) {
    const item = ph.catalogId ? facts.items.get(ph.catalogId) : undefined;
    if (item && counterRuleOf(ph, facts) === "recalledBatches")
      out.set(productId, (b) => batchRecalled(item, b.batchKey, batchKey));
  }
  return out;
}

/** A medicine's line keeps its class and generic as they are now (the counter's, if it sent one). */
function withPh(
  line: SaleLine,
  medicines: Map<string, PharmacyProduct>,
  facts: CatalogFacts,
): SaleLine {
  const ph = medicines.get(line.productId);
  if (!ph || line.ph) return line;
  return { ...line, ph: salePhSnapshot(ph, facts) };
}

/**
 * A sale line as the device keeps it. A line of an MRP product names the MRP it was priced from
 * (the product's MRP now, when the counter did not say), so the server can honour it after the owner
 * changes the MRP. A line sold in a pack level costs the purchase price (per base unit) times the
 * level's size, the same as the server works it out. A grocery line is kept exactly as it came.
 */
function pricedLine(line: SaleLine, products: Map<string, Product>): SaleLine {
  const product = products.get(line.productId);
  if (!product) return line;
  const anchor = mrpOf(product);
  return {
    ...line,
    ...(!line.priceRef && anchor
      ? { priceRef: { batchId: null, mrp: anchor.mrp, mrpPer: anchor.mrpPer } }
      : {}),
    ...(line.factor !== 1 ? { unitCost: costFor(product, line.factor) } : {}),
  };
}

/**
 * The batches each line of a product that keeps batches comes from. A line that says (the counter
 * worked it out with allocateCart) is checked: its batches are this product's, can be sold today
 * and hold enough, and stock not entered yet is taken only by a manager or for a product still
 * uncounted. A line that does not say is allocated here the same way, after the lines that did.
 * Lines of other products (every grocery line) are left exactly as they are, and nothing is read
 * for them.
 */
async function withAllocations(
  db: StoreDB,
  ctx: LocalContext,
  input: SaleLine[],
  products: Map<string, Product>,
  recalled: Map<string, (batch: Pick<Batch, "batchKey">) => boolean>,
): Promise<{ lines: SaleLine[]; batches: Map<string, Batch[]> }> {
  const tracked = new Set(
    [...products.values()].filter((p) => p.trackBatch).map((p) => p.id),
  );
  const batches = new Map<string, Batch[]>();
  if (!input.some((l) => tracked.has(l.productId)))
    return { lines: input, batches };
  for (const [id, list] of await batchesByProducts(db, tracked))
    batches.set(id, list);
  const today = await shopToday(db);
  const canOverdraw = can(ctx.role, "stock.adjust");

  // What is left to take: each batch's stock, and each product's (positive) pool.
  const remaining = new Map<string, number>();
  const poolLeft = new Map<string, number>();
  for (const productId of tracked) {
    const own = batches.get(productId) ?? [];
    for (const b of own) remaining.set(b.id, b.qty);
    const product = products.get(productId) as Product;
    const inBatches = own.reduce((sum, b) => sum + b.qty, 0);
    poolLeft.set(productId, Math.max(0, product.stock - inBatches));
  }

  const lines = [...input];
  for (const [index, line] of input.entries()) {
    if (!tracked.has(line.productId) || !line.batches) continue;
    const product = products.get(line.productId) as Product;
    const own = batches.get(product.id) ?? [];
    const byId = new Map(own.map((b) => [b.id, b]));
    const parts: AllocationPart[] = [];
    for (const part of line.batches) {
      if (part.batchId === null) {
        const left = (poolLeft.get(product.id) ?? 0) - part.qty;
        poolLeft.set(product.id, Math.max(0, left));
        if (left < 0 && product.stockStatus !== "uncounted" && !canOverdraw)
          throw new ConflictError("NEEDS_MANAGER");
        parts.push(part);
        continue;
      }
      const batch = byId.get(resolveBatchId(part.batchId, byId));
      if (batch?.status !== "active") throw new ConflictError("invalidBatch");
      // A batch named by a recall is never sold, by anyone.
      if (recalled.get(product.id)?.(batch))
        throw new ConflictError("RECALLED_BATCH");
      // Expired medicine is never sold, by anyone.
      if (isExpired(batch.expiry, today))
        throw new ConflictError("EXPIRED_BATCH");
      const left = (remaining.get(batch.id) ?? 0) - part.qty;
      if (left < 0) throw new ConflictError("BATCH_SHORT");
      remaining.set(batch.id, left);
      parts.push({ ...part, batchId: batch.id });
    }
    lines[index] = { ...line, batches: parts };
  }

  const open = input.flatMap((l, i) =>
    tracked.has(l.productId) && !l.batches ? [i] : [],
  );
  if (open.length > 0) {
    // Allocate against what the lines above left.
    const productsById = new Map<string, Product>();
    const left = new Map<string, BatchRow[]>();
    for (const productId of tracked) {
      const isRecalled = recalled.get(productId);
      const own = (batches.get(productId) ?? []).map((b) => ({
        ...b,
        qty: remaining.get(b.id) ?? b.qty,
        // First expiry first skips a recalled batch, as it skips one set aside.
        ...(isRecalled?.(b) && b.status === "active"
          ? { status: "quarantined" as const }
          : {}),
      }));
      left.set(productId, own);
      const product = products.get(productId) as Product;
      productsById.set(productId, {
        ...product,
        stock:
          (poolLeft.get(productId) ?? 0) +
          own.reduce((sum, b) => sum + b.qty, 0),
      });
    }
    const results = allocateCart(
      open.map((i) => input[i]),
      {
        productsById,
        batchesByProduct: left,
        today,
        roleCanOverdraw: canOverdraw,
      },
    );
    open.forEach((lineIndex, k) => {
      const result = results[k];
      if (!result) return;
      if (result.blocked)
        throw new ConflictError(
          result.blocked === "pinnedUnavailable"
            ? "invalidBatch"
            : result.blocked === "boxSize"
              ? "BOX_SIZE"
              : "EXPIRED_BATCH",
        );
      if (result.needsManager) throw new ConflictError("NEEDS_MANAGER");
      if (result.batches.length > MAX_LINE_ALLOCATIONS)
        throw new ConflictError("TOO_MANY_BATCHES");
      const line = input[lineIndex];
      lines[lineIndex] = {
        ...line,
        batches: result.batches,
        ...(!line.priceRef && result.priceRef
          ? { priceRef: result.priceRef }
          : {}),
      };
    });
  }
  return { lines, batches };
}

/**
 * A line taken from batches costs what those batches cost (each at its own average; the pool at the
 * purchase price), per one of the line's unit: the same rule the server applies.
 */
function batchCost(
  line: SaleLine,
  products: Map<string, Product>,
  batches: Map<string, Batch[]>,
): SaleLine {
  const product = products.get(line.productId);
  if (!product || !line.batches?.length) return line;
  const byId = new Map(
    (batches.get(product.id) ?? []).map((b) => [b.id, b] as const),
  );
  const unitCost = allocationsUnitCost(line.batches, line.qty, (batchId, q) => {
    const batch = batchId ? byId.get(batchId) : undefined;
    return allocCost(
      batch ? avgCost(batch, product.purchasePrice) : product.purchasePrice,
      q,
    );
  });
  return { ...line, unitCost };
}

/** Cancelling a sale never edits it: it adds reversing movements and ledger entries and flags the sale. */
export async function saleVoid(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"sale.void">,
  now: string,
): Promise<CommandPayload<"sale.void">> {
  const sale = await db.sales.get(input.saleId);
  if (!sale) throw new NotFoundError("sale");
  if (sale.status === "voided") throw new AlreadyExistsError("void");
  const items = await db.saleItems.where("saleId").equals(sale.id).sortBy("id");
  // Same order as when the sale was created, so reversal ids line up with the server's.
  const ordered = items.sort(
    (a, b) => Number(a.id.split(":i")[1]) - Number(b.id.split(":i")[1]),
  );

  // Goods already brought back by returns are in stock again, and money already taken off the
  // customer's due is not owed any more: cancelling the sale reverses only what is left.
  // Once anything has come back, the rest also comes back as a return (it keeps stock, dues and
  // cash right and every figure in the reports adding up); a cancellation would reverse it twice.
  const earlierReturns = await db.returns
    .where("refId")
    .equals(sale.id)
    .filter((r) => r.kind === "sale" && r.status !== "voided")
    .toArray();
  if (earlierReturns.length > 0) throw new ConflictError("HAS_RETURNS");
  // In base units: a strip line of 10 tablets puts 10 tablets back. A line taken from batches goes
  // back to each of them (a batch merged since: to the one that holds its stock now).
  const byId = new Map<string, Batch>();
  const withBatches = ordered.filter((i) => i.batches?.length);
  if (withBatches.length > 0)
    for (const list of (
      await batchesByProducts(
        db,
        withBatches.map((i) => i.productId),
      )
    ).values())
      for (const b of list) byId.set(b.id, b);
  const back = (batchId: string | null) =>
    batchId === null ? null : resolveBatchId(batchId, byId);
  // What a cancellation of each line puts back: one entry per batch (or one for the line).
  const left = ordered.map((item) =>
    item.batches?.length
      ? item.batches.map((part) => ({
          productId: item.productId,
          qty: part.qty,
          batchId: back(part.batchId),
        }))
      : [{ productId: item.productId, qty: stockQty(item) }],
  );
  // What the sale put on the customer's balance: its due, and the store credit it used up.
  const dueLeft = sale.due + (sale.creditUsed ?? 0);

  const live = new Set<string>();
  for (const productId of new Set(ordered.map((i) => i.productId))) {
    const product = await db.products.get(productId);
    if (product && !product.deletedAt) live.add(productId);
  }
  await addMovements(
    db,
    ctx,
    ordered.flatMap((item, index): MovementSpec[] =>
      live.has(item.productId)
        ? left[index]
            .map((part, k) => ({
              id: item.batches?.length
                ? saleRecordIds.voidAllocMovement(
                    sale.id,
                    index,
                    k,
                    item.batches.length,
                  )
                : saleRecordIds.voidMovement(sale.id, index),
              productId: item.productId,
              type: "sale_return" as const,
              qtyDelta: part.qty,
              note: sale.invoiceNo,
              refType: "sale_void",
              refId: sale.id,
              batchId: "batchId" in part ? part.batchId : undefined,
            }))
            .filter((m) => m.qtyDelta > 0)
        : [],
    ),
    now,
  );
  const lines = left.flat().filter((l) => l.qty > 0);
  for (const [productId, qty] of qtyByProduct(lines)) {
    if (live.has(productId)) await moveStock(db, productId, qty, now);
  }

  if (dueLeft > 0 && sale.customerId) {
    const customer = await db.customers.get(sale.customerId);
    if (customer && !customer.deletedAt) {
      await db.customers.update(customer.id, {
        balance: customer.balance - dueLeft,
        version: customer.version + 1,
        updatedAt: now,
      });
      await db.ledgerEntries.add({
        id: saleRecordIds.voidLedger(sale.id),
        storeId: ctx.storeId,
        partyType: "customer",
        partyId: customer.id,
        amountDelta: -dueLeft,
        refType: "sale_void",
        refId: sale.id,
        note: sale.invoiceNo,
        createdAt: now,
        updatedAt: now,
        createdBy: ctx.actorUserId,
        deviceId: ctx.deviceId,
        version: 1,
      });
    }
  }

  await db.sales.update(sale.id, {
    status: "voided",
    voidedAt: now,
    voidReason: input.reason,
    voidedBy: ctx.actorUserId,
    version: sale.version + 1,
    updatedAt: now,
  });

  // The extra this sale kept on the customer's account is a payment of its own: it is cancelled
  // here too when asked (the sale is already marked cancelled, so the payment may go).
  let paymentAmount = 0;
  if (input.voidPayment) {
    const linked = await db.payments.get(saleRecordIds.payment(sale.id));
    if (linked && linked.status !== "voided") {
      await paymentVoid(db, ctx, { id: linked.id, reason: input.reason }, now);
      paymentAmount = linked.amount;
    }
  }

  return {
    ...input,
    customerId: sale.customerId,
    due: dueLeft,
    paymentAmount,
    lines,
  };
}
