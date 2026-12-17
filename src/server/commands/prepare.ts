import { can } from "@/auth/permissions";
import type { CommandInput, CommandType } from "@/commands/definitions";
import {
  allocateCart,
  type BatchProduct,
  type BatchRow,
  batchKey,
  type LineAllocation,
} from "@/lib/batches";
import { batchRecalled, effectiveRx, pharmacyProductId } from "@/lib/catalog";
import { onlineNumber, onlineSku, yearMonth } from "@/lib/doc-number";
import { todayYmd } from "@/lib/expiry";
import { stockQty } from "@/lib/packs";
import { methodSettingKey } from "@/lib/payment-methods";
import { purchaseLineBase } from "@/lib/purchase-math";
import { saleRecordIds } from "@/lib/sale-math";
import { unitSettingKey } from "@/lib/units";
import { type CatalogItemFacts, catalogItemFacts } from "../catalog/store";
import { storeTimeZone } from "../data/service";
import { PrepareRejection } from "../sync/push";
import { batchesOfProducts } from "./batches";
import { type CounterRecord, counterRecords, counterRules } from "./medicines";
import { serverLinePrices } from "./sales";
import type { ServerCtx } from "./types";

/**
 * Online, the browser sends only what the person did ("sell these, to this customer"). The server
 * works out the rest, from its own records, inside the same transaction as the change:
 *   - document numbers (2610-00042) and automatic SKUs (00042), from counters, so they are unique
 *     across the whole shop and can never equal a number a device made offline;
 *   - what things cost and what they are listed at (never taken from the browser, so a cashier
 *     cannot hide a price change or inflate a refund);
 *   - who the customer or supplier was, and what a cancelled sale touched;
 *   - the version an edit is based on.
 * The result is exactly the payload a device would have queued, so the same handlers apply it.
 */

type Doc = Record<string, unknown> & { _id: string };

/** The next number of a counter, reserved inside the transaction (it commits or rolls back with the document). */
async function nextCount(ctx: ServerCtx, key: string): Promise<number> {
  const counter = await ctx.db
    .collection<{ _id: string; seq: number }>("counters")
    .findOneAndUpdate(
      { _id: `${ctx.storeId}:${key}` },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", session: ctx.session },
    );
  return counter?.seq ?? 1;
}

async function storeMonth(ctx: ServerCtx): Promise<string> {
  // The time zone is remembered for a few seconds (it almost never changes), so a sale does not
  // read the shop's record just to name the month.
  return yearMonth(ctx.opCreatedAt, await storeTimeZone(ctx.db, ctx.storeId));
}

async function documentNumber(ctx: ServerCtx, prefix: string) {
  const month = await storeMonth(ctx);
  return onlineNumber(
    prefix,
    month,
    await nextCount(ctx, `${prefix || "S"}:${month}`),
  );
}

const find = (ctx: ServerCtx, collection: string, id: string) =>
  ctx.db
    .collection<Doc>(collection)
    .findOne({ _id: id, storeId: ctx.storeId }, { session: ctx.session });

/** Edits carry the version the person was looking at, so a clash with someone else is noticed. */
const withBase = async <I extends object>(
  _ctx: ServerCtx,
  input: I,
  baseVersion?: number,
) => {
  if (baseVersion === undefined)
    throw new PrepareRejection("BASE_VERSION_REQUIRED");
  return { ...input, baseVersion };
};
const passthrough = async <I>(_ctx: ServerCtx, input: I) => input;

type Lines = Array<{
  itemIndex: number;
  productId: string;
  qty: number;
  /** A sale return may name the level it comes back in (4 tablets of a strip line). */
  unit?: string;
  factor?: number;
  /** A purchase return may say its base quantity (a box line sending back a strip). */
  qtyBase?: number;
  /** A sale return: the batches it comes back to, and whether it goes back on the shelf. */
  batches?: Array<{ batchId: string | null; qty: number }>;
  restock?: boolean;
  discardReason?: string;
}>;
interface StoredItem {
  productId: string;
  productName: string;
  productNameBn: string;
  unit: string;
  unitPrice?: number;
  unitCost?: number;
  qty: number;
  factor?: number;
  /** A sale line taken from batches. */
  batches?: Array<{ batchId: string | null; qty: number }>;
}

/** Rebuilds a return's lines from the original document, so the refund is what was really paid. */
function rebuildLines(
  items: StoredItem[],
  lines: Lines,
  amountField: "unitPrice" | "unitCost",
) {
  return lines.map((line) => {
    const item = items[line.itemIndex];
    if (!item || item.productId !== line.productId)
      throw new PrepareRejection("INVALID_LINE");
    const base = {
      itemIndex: line.itemIndex,
      productId: item.productId,
      productName: item.productName,
      productNameBn: item.productNameBn ?? "",
      unit: item.unit,
      qty: line.qty,
      [amountField]: item[amountField] ?? 0,
    };
    // A purchase line goes back in its own level (its base quantity worked out by the handler).
    if (amountField !== "unitPrice")
      return {
        ...base,
        ...(line.factor !== undefined ? { factor: line.factor } : {}),
        ...(line.qtyBase !== undefined ? { qtyBase: line.qtyBase } : {}),
      };
    // A sale line can come back in any level of the product; without one it is the sold line's.
    const named = line.factor !== undefined && !!line.unit;
    const factor = named ? (line.factor as number) : (item.factor ?? 1);
    return {
      ...base,
      unit: named ? (line.unit as string) : item.unit,
      factor,
      qtyBase: line.qty * factor,
      // Which batches it comes back to (checked by the handler against the sale) and whether it
      // goes back on the shelf.
      ...(line.batches?.length ? { batches: line.batches } : {}),
      ...(line.restock !== undefined ? { restock: line.restock } : {}),
      ...(line.discardReason ? { discardReason: line.discardReason } : {}),
    };
  });
}

/**
 * A SKU or barcode may belong to one product of the shop. Checked here, inside the same
 * transaction as the save, so two people saving at once cannot both take it (the form used to ask
 * the server first, in a separate request, and then save).
 */
async function ensureUniqueCodes(
  ctx: ServerCtx,
  codes: { sku?: string; barcode?: string },
  ignoreId?: string,
) {
  for (const field of ["barcode", "sku"] as const) {
    const value = (codes[field] ?? "").trim();
    if (!value) continue;
    const clash = await ctx.db.collection("products").findOne(
      {
        storeId: ctx.storeId,
        deletedAt: null,
        [field]: value,
        ...(ignoreId ? { _id: { $ne: ignoreId } } : {}),
      } as never,
      { session: ctx.session, projection: { _id: 1 } },
    );
    if (clash)
      throw new PrepareRejection(
        field === "sku" ? "DUPLICATE_SKU" : "DUPLICATE_BARCODE",
      );
  }
}

/**
 * A sale line's register snapshot (plan §4.7, N14), worked out as the device does
 * (src/features/pharmacy/catalog/facts.ts salePhSnapshot): the stricter of the catalog's class and
 * the shop's, and the shop's generic text or the catalog's.
 */
function phSnapshot(
  record: CounterRecord,
  facts: ReadonlyMap<string, CatalogItemFacts>,
): { rx: string; gen: string } {
  const item = record.catalogId ? facts.get(record.catalogId) : undefined;
  return {
    rx: effectiveRx(item?.rx, record.rxClass),
    gen: (record.generic || item?.genericText || "").slice(0, 300),
  };
}

/** Why the counter may not sell a line (nothing has left the shop yet: online is refused). */
const BLOCKED: Record<NonNullable<LineAllocation["blocked"]>, string> = {
  onlyExpired: "EXPIRED_ONLY",
  pinnedExpired: "BATCH_EXPIRED",
  pinnedUnavailable: "BATCH_UNAVAILABLE",
  boxSize: "BOX_SIZE",
};

/**
 * Online sales of products kept in batches (plan §6.6.6): the batches are read inside the
 * transaction (and kept for the handler), and every line is allocated with the same function the
 * device uses. An expired-only line, an expired or unavailable pinned batch, and stock not entered
 * yet without a manager are refused. A line priced lower than the browser showed is simply
 * cheaper; one that would cost more is refused (PRICE_CHANGED) so the person sees the new price
 * first. A line pins a batch by sending it as its only allocation and its price reference.
 */
async function allocateOnline(
  ctx: ServerCtx,
  input: CommandInput<"sale.create">["lines"],
  priced: Array<
    Record<string, unknown> & { listPrice: number; unitPrice: number }
  >,
  products: Doc[],
) {
  const tracked = products.filter(
    (p) => p.trackBatch === true && p.deletedAt == null,
  );
  if (tracked.length === 0) return priced;
  // The medicines' pharmacy records (one read, never for a grocery sale): a banned medicine is not
  // sold (plan §4.7); a recall names batches, which FEFO then skips like set-aside ones; and each
  // line keeps its register snapshot (`ph`: class and generic), which an online device cannot
  // write itself (its pharmacy records are on the server).
  const records = await counterRecords(
    ctx,
    tracked.map((p) => p._id),
  );
  const rules = await counterRules(
    ctx,
    tracked.map((p) => p._id),
    records,
  );
  for (const r of rules.values())
    if (r.rule === "banned") throw new PrepareRejection("BANNED_ITEM");
  const stored = await batchesOfProducts(
    ctx,
    tracked.map((p) => p._id),
  );
  ctx.scratch?.set("batches", new Map(stored.map((b) => [b._id, b])));
  const batchesByProduct = new Map<string, BatchRow[]>();
  for (const b of stored) {
    const rule = rules.get(b.productId);
    const recalled =
      rule?.rule === "recalledBatches" &&
      batchRecalled(
        { status: "recalled", recallBatchKeys: rule.recallBatchKeys },
        b.batchKey,
        batchKey,
      );
    batchesByProduct.set(b.productId, [
      ...(batchesByProduct.get(b.productId) ?? []),
      {
        ...b,
        id: b._id,
        ...(recalled && b.status === "active" ? { status: "recalled" } : {}),
      } as unknown as BatchRow,
    ]);
  }
  const productsById = new Map<string, BatchProduct>(
    tracked.map((p) => [
      p._id,
      {
        id: p._id,
        stock: Number(p.stock ?? 0),
        unit: String(p.unit ?? "pcs") as BatchProduct["unit"],
        packs: (p.packs as BatchProduct["packs"]) ?? null,
        sellingPrice: Number(p.sellingPrice ?? 0),
        mrp: p.mrp as number | null | undefined,
        mrpPer: p.mrpPer as number | null | undefined,
        trackBatch: true,
        stockStatus: p.stockStatus as BatchProduct["stockStatus"],
      },
    ]),
  );
  // The catalog's class and generic of the linked ones (remembered between sales).
  const facts = await catalogItemFacts(
    ctx.db,
    [...records.values()]
      .map((r) => r.catalogId)
      .filter((id): id is string => !!id),
  );
  const pinOf = (line: (typeof input)[number]) => {
    const only = line.batches?.length === 1 ? line.batches[0].batchId : null;
    return only && only === line.priceRef?.batchId ? only : null;
  };
  const allocations = allocateCart(
    input.map((l) => ({
      productId: l.productId,
      qty: l.qty,
      factor: l.factor,
      pinnedBatchId: pinOf(l),
    })),
    {
      productsById,
      batchesByProduct,
      today: todayYmd(
        await storeTimeZone(ctx.db, ctx.storeId),
        Date.parse(ctx.opCreatedAt),
      ),
      roleCanOverdraw: can(ctx.role, "stock.adjust"),
    },
  );
  return priced.map((line, i) => {
    const a = allocations[i];
    if (!a) return line;
    if (a.blocked)
      throw new PrepareRejection(
        rules.get(input[i].productId)?.rule === "recalledBatches" &&
          a.blocked !== "boxSize" &&
          a.blocked !== "pinnedExpired"
          ? "RECALLED_BATCH"
          : BLOCKED[a.blocked],
      );
    if (a.needsManager) throw new PrepareRejection("NEEDS_MANAGER");
    const sent = input[i];
    const record = records.get(sent.productId);
    const overridden = sent.unitPrice !== sent.listPrice;
    // The price never goes up without the person seeing it.
    if (!overridden && a.unitPrice > sent.unitPrice)
      throw new PrepareRejection("PRICE_CHANGED");
    return {
      ...line,
      ...(record && !sent.ph ? { ph: phSnapshot(record, facts) } : {}),
      batches: a.batches,
      ...(a.priceRef ? { priceRef: a.priceRef } : {}),
      listPrice: a.unitPrice,
      unitPrice: overridden ? sent.unitPrice : a.unitPrice,
    };
  });
}

/**
 * A new product's codes: a typed SKU or barcode must be free (`ignoreId`: the product it replaces),
 * and a blank SKU gets the next free short number (skipping any already typed in by hand).
 */
async function withSku<P extends { sku: string; barcode?: string }>(
  ctx: ServerCtx,
  product: P,
  ignoreId?: string,
): Promise<P> {
  await ensureUniqueCodes(ctx, product, ignoreId);
  if (product.sku.trim()) return product;
  const products = ctx.db.collection("products");
  for (let guard = 0; guard < 50; guard++) {
    const sku = onlineSku(await nextCount(ctx, "sku"));
    const taken = await products.findOne(
      { storeId: ctx.storeId, deletedAt: null, sku },
      { session: ctx.session, projection: { _id: 1 } },
    );
    if (!taken) return { ...product, sku };
  }
  throw new PrepareRejection("SKU_UNAVAILABLE");
}

export const preparePayload: {
  [T in CommandType]: (
    ctx: ServerCtx,
    input: CommandInput<T>,
    baseVersion?: number,
  ) => Promise<unknown>;
} = {
  "category.create": passthrough,
  "category.update": withBase,
  "category.delete": withBase,

  "product.create": (ctx, input) => withSku(ctx, input),
  "product.update": async (ctx, input, baseVersion) => {
    await ensureUniqueCodes(ctx, input.changes, input.id);
    return withBase(ctx, input, baseVersion);
  },
  "product.delete": withBase,
  "medicine.create": async (ctx, input) => ({
    ...input,
    product: await withSku(ctx, input.product),
  }),
  "medicine.update": async (ctx, input, baseVersion) => {
    if (input.changes) await ensureUniqueCodes(ctx, input.changes, input.id);
    // The versions the edit is based on: the product's as the person saw it (needed only when
    // product fields change), the pharmacy record's as it is now (its fields merge, last write wins).
    const product = await find(ctx, "products", input.id);
    if (!product) throw new PrepareRejection("NOT_FOUND");
    if (input.changes && baseVersion === undefined)
      throw new PrepareRejection("BASE_VERSION_REQUIRED");
    const ph = await ctx.db
      .collection<{ _id: string; version?: number }>("pharmacyProducts")
      .findOne(
        { _id: pharmacyProductId(input.id), storeId: ctx.storeId },
        { session: ctx.session, projection: { version: 1 } },
      );
    return {
      ...input,
      baseVersion: baseVersion ?? Number(product.version ?? 0),
      phBaseVersion: ph?.version ?? 0,
    };
  },
  "medicine.quickAdd": passthrough,
  "product.rebase": async (ctx, input) => ({
    ...input,
    newProduct: await withSku(ctx, input.newProduct, input.fromId),
  }),
  "stock.adjust": passthrough,
  "stock.opening": passthrough,
  "batch.update": withBase,
  "batch.transfer": passthrough,
  "batch.merge": passthrough,

  "customer.create": passthrough,
  "customer.update": withBase,
  "customer.delete": withBase,

  "sale.create": async (ctx, input) => {
    const ids = [...new Set(input.lines.map((l) => l.productId))];
    // Every product of THIS shop, deleted ones too (a product deleted a moment ago still sells).
    const found = await ctx.db
      .collection<Doc>("products")
      .find(
        { _id: { $in: ids }, storeId: ctx.storeId },
        { session: ctx.session },
      )
      .toArray();
    // An id that is not one of this shop's products at all (another shop's, or made up) is refused,
    // so a sale can never carry a reference into someone else's records.
    if (found.length !== ids.length) throw new PrepareRejection("NOT_FOUND");
    const products = new Map(found.map((p) => [p._id, p]));
    ctx.scratch?.set(
      `products:${ids.slice().sort().join(",")}`,
      new Map(found.filter((p) => p.deletedAt == null).map((p) => [p._id, p])),
    );
    // What an item costs and is listed at comes from the shop's records, not from the browser
    // (per line unit, by the same rule as saleCreate).
    const priced = input.lines.map((line) => {
      const product = products.get(line.productId);
      return product
        ? { ...line, ...serverLinePrices(product, line, ctx.opCreatedAt) }
        : line;
    });
    // Medicines kept in batches are taken from them here, first expiry first, as the device would.
    const lines = await allocateOnline(ctx, input.lines, priced, found);
    const customer = input.customerId
      ? await find(ctx, "customers", input.customerId)
      : null;
    // A customer that is not in THIS shop (an id of another shop, or a made-up one) is refused, so a
    // sale can never carry a reference into someone else's records.
    if (input.customerId && !customer) throw new PrepareRejection("NOT_FOUND");
    if (customer) ctx.scratch?.set(`customer:${customer._id}`, customer);
    return {
      ...input,
      lines,
      customerName: customer ? String(customer.name) : input.customerName,
      customerPhone: customer ? String(customer.phone ?? "") : "",
      invoiceNo: await documentNumber(ctx, ""),
    };
  },
  "sale.void": async (ctx, input) => {
    const sale = await find(ctx, "sales", input.saleId);
    if (!sale) throw new PrepareRejection("NOT_FOUND");
    const items = (sale.items as StoredItem[]) ?? [];
    // The extra the sale kept on the customer's account, when it is to be cancelled with the sale.
    const linked = input.voidPayment
      ? await find(ctx, "payments", saleRecordIds.payment(input.saleId))
      : null;
    return {
      ...input,
      customerId: (sale.customerId as string | null) ?? null,
      // What the sale put on the balance: its due plus the store credit it used up.
      due: Number(sale.due ?? 0) + Number(sale.creditUsed ?? 0),
      paymentAmount:
        linked && linked.status !== "voided" ? Number(linked.amount ?? 0) : 0,
      // In base units (a strip line puts its tablets back); a line taken from batches goes back to
      // each of them.
      lines: items.flatMap((i) =>
        i.batches?.length
          ? i.batches.map((b) => ({
              productId: i.productId,
              qty: b.qty,
              batchId: b.batchId,
            }))
          : [{ productId: i.productId, qty: stockQty(i) }],
      ),
    };
  },

  "supplier.create": passthrough,
  "supplier.update": withBase,
  "supplier.delete": withBase,
  "purchase.create": async (ctx, input) => ({
    ...input,
    purchaseNo: await documentNumber(ctx, "P"),
  }),

  "party.openingBalance": passthrough,
  "payment.collect": passthrough,
  "payment.pay": passthrough,
  "drawer.set": passthrough,
  "expense.create": passthrough,
  "expense.void": passthrough,
  "payment.void": passthrough,
  "return.void": async (ctx, input) => {
    const ret = await find(ctx, "returns", input.id);
    if (!ret) throw new PrepareRejection("NOT_FOUND");
    const kind = ret.kind as "sale" | "purchase";
    const stored =
      (ret.lines as Array<{
        productId: string;
        qty: number;
        qtyBase?: number;
        batches?: Array<{ batchId: string | null; qty: number }>;
        batchId?: string | null;
        amount?: number;
        restock?: boolean;
      }>) ?? [];
    const credited =
      typeof ret.credited === "number"
        ? ret.credited
        : ret.settlement === "credit"
          ? Number(ret.total ?? 0)
          : 0;
    return {
      ...input,
      kind,
      partyId: (ret.partyId as string | null) ?? null,
      credited,
      // What the return did to stock (per batch, with the cost a purchase return took out of it),
      // which the cancellation undoes.
      stock:
        kind === "purchase"
          ? stored.map((l) => ({
              productId: l.productId,
              qty: -(l.qtyBase ?? l.qty),
              ...(l.batchId
                ? {
                    batchId: l.batchId,
                    ...(typeof l.amount === "number"
                      ? { costDelta: -l.amount }
                      : {}),
                  }
                : {}),
            }))
          : stored
              .filter((l) => (l.restock ?? ret.restock) !== false)
              .flatMap((l) =>
                l.batches?.length
                  ? l.batches.map((b) => ({
                      productId: l.productId,
                      qty: b.qty,
                      batchId: b.batchId,
                    }))
                  : [{ productId: l.productId, qty: l.qtyBase ?? l.qty }],
              ),
    };
  },
  "purchase.void": async (ctx, input) => {
    const purchase = await find(ctx, "purchases", input.purchaseId);
    if (!purchase) throw new PrepareRejection("NOT_FOUND");
    const linked = await find(ctx, "payments", `${input.purchaseId}:p`);
    const items =
      (purchase.items as Array<{
        productId: string;
        qty: number;
        factor?: number;
        freeQty?: number;
        batchId?: string | null;
        landed?: number;
      }>) ?? [];
    return {
      ...input,
      supplierId: (purchase.supplierId as string | null) ?? null,
      due: Number(purchase.due ?? 0),
      paymentAmount:
        linked && linked.status !== "voided" ? Number(linked.amount ?? 0) : 0,
      // What leaves stock: paid and free units in base units, from the line's batch with the cost
      // it brought in.
      lines: items.map((i) => ({
        productId: i.productId,
        qty: purchaseLineBase(i),
        ...(i.batchId
          ? {
              batchId: i.batchId,
              ...(typeof i.landed === "number" ? { costDelta: i.landed } : {}),
            }
          : {}),
      })),
    };
  },

  "saleReturn.create": async (ctx, input) => {
    const sale = await find(ctx, "sales", input.saleId);
    if (!sale || sale.status === "voided")
      throw new PrepareRejection("NOT_FOUND");
    if (
      input.cashBack === undefined &&
      input.settlement === "credit" &&
      !sale.customerId
    )
      throw new PrepareRejection("NO_CUSTOMER");
    return {
      ...input,
      lines: rebuildLines(
        (sale.items as StoredItem[]) ?? [],
        input.lines,
        "unitPrice",
      ),
      customerId: (sale.customerId as string | null) ?? null,
      returnNo: await documentNumber(ctx, "R"),
    };
  },
  "purchaseReturn.create": async (ctx, input) => {
    const purchase = await find(ctx, "purchases", input.purchaseId);
    if (!purchase) throw new PrepareRejection("NOT_FOUND");
    if (
      input.cashBack === undefined &&
      input.settlement === "credit" &&
      !purchase.supplierId
    )
      throw new PrepareRejection("NO_SUPPLIER");
    return {
      ...input,
      lines: rebuildLines(
        (purchase.items as StoredItem[]) ?? [],
        input.lines,
        "unitCost",
      ),
      supplierId: (purchase.supplierId as string | null) ?? null,
      returnNo: await documentNumber(ctx, "PR"),
    };
  },

  "paymentMethod.save": async (ctx, input) => {
    const existing = await ctx.db
      .collection<{ _id: string; version?: number }>("settings")
      .findOne(
        { _id: `${ctx.storeId}:${methodSettingKey(input.code)}` },
        { session: ctx.session },
      );
    return { ...input, baseVersion: existing?.version ?? 0 };
  },

  "unit.save": async (ctx, input) => {
    const existing = await ctx.db
      .collection<{ _id: string; version?: number }>("settings")
      .findOne(
        { _id: `${ctx.storeId}:${unitSettingKey(input.code)}` },
        { session: ctx.session },
      );
    return { ...input, baseVersion: existing?.version ?? 0 };
  },

  "setting.set": async (ctx, input) => {
    const existing = await ctx.db
      .collection<{ _id: string; version?: number }>("settings")
      .findOne(
        { _id: `${ctx.storeId}:${input.key}` },
        { session: ctx.session },
      );
    return { ...input, baseVersion: existing?.version ?? 0 };
  },
};
