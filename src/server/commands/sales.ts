import { can } from "@/auth/permissions";
import type { CommandPayload } from "@/commands/definitions";
import {
  aboveMrp,
  costFor,
  levelOfFactor,
  listPriceFor,
  mrpOf,
  type PackLevel,
  type PriceRef,
  saleListPrice,
  stockQty,
} from "@/lib/packs";
import type { EarlierReturn } from "@/lib/refund";
import {
  computeTotals,
  lineAmount,
  qtyByProduct,
  saleRecordIds,
} from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { allocSeq } from "../sync/txn";
import type { StoredDoc } from "./master-data";
import { toWire } from "./master-data";
import type { StoredMovement } from "./products";
import { paymentCreate, paymentVoid } from "./purchasing";
import type { ApplyResult, ServerCtx } from "./types";

interface StoredSaleItem {
  id: string;
  productId: string;
  productName: string;
  productNameBn: string;
  unit: string;
  /** Milli-units of `unit`. */
  qty: number;
  /** Base units in one of `unit` (absent = 1: every grocery line and every older one). */
  factor?: number;
  /** The MRP the line was priced from (pharmacy). */
  priceRef?: PriceRef;
  /** Prices and cost per 1 of `unit`. */
  listPrice: number;
  unitPrice: number;
  unitCost: number;
  discount: number;
  lineTotal: number;
}

interface StoredSale {
  _id: string;
  storeId: string;
  invoiceNo: string;
  customerId: string | null;
  customerName: string;
  customerPhone?: string;
  /** For searching on the server; devices work these out themselves. */
  searchWords?: string[];
  subtotal: number;
  discount: number;
  total: number;
  creditUsed?: number;
  /** Cash handed over (above `paid` when change was given). Absent on older sales. */
  tendered?: number;
  /** What the customer owed before this sale (জের), for the receipt. */
  previousDue?: number;
  /** The customer's balance before this sale (owes > 0, advance < 0), for the receipt. */
  balanceBefore?: number;
  /** Extra money kept on the customer's account (saved as a payment). */
  toAccount?: number;
  paid: number;
  due: number;
  paymentMethod: string;
  notes: string;
  status: "active" | "voided";
  itemCount: number;
  items: StoredSaleItem[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  deletedAt: string | null;
  voidedAt?: string | null;
  voidReason?: string;
  voidedBy?: string | null;
  syncSeq: number;
}

interface StoredLedger {
  _id: string;
  storeId: string;
  partyType: "customer";
  partyId: string;
  amountDelta: number;
  refType: string;
  refId: string;
  note: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq: number;
}

const wire = (
  collection: WireChange["collection"],
  doc: unknown,
): WireChange => ({
  collection,
  doc: toWire(doc as StoredDoc),
});
const later = (a: string, b: string) => (a > b ? a : b);

/**
 * Products (by id) that still exist, so a sale of something deleted in the meantime is still
 * recorded (the goods did leave the shop) without trying to move stock that is not there.
 */
async function liveProducts(ctx: ServerCtx, ids: string[]) {
  // The prepare step (online sales) just read exactly these, in this same transaction.
  const prepared = ctx.scratch?.get(`products:${ids.slice().sort().join(",")}`);
  if (prepared) return prepared as Map<string, StoredDoc>;
  const found = await ctx.db
    .collection<StoredDoc>("products")
    .find(
      { _id: { $in: ids }, storeId: ctx.storeId, deletedAt: null },
      { session: ctx.session },
    )
    .toArray();
  return new Map(found.map((p) => [p._id, p]));
}

/**
 * What a line is listed at and what one of it cost the shop (both per line unit: per strip for a
 * strip line), from the shop's own product record, never from the device: otherwise a device could
 * claim the list price was whatever it charged, and sell below it without the price-override
 * permission. Shared with the online path (prepare.ts).
 *   - MRP product: the level price of the MRP the line was priced from, while that is the product's
 *     MRP or was until the owner changed it after the sale was rung up; else of the current MRP.
 *   - Otherwise: the selling price (per base unit) times the level size.
 */
export function serverLinePrices(
  product: Record<string, unknown>,
  line: {
    factor?: number;
    priceRef?: PriceRef | null;
    listPrice: number;
  },
  opCreatedAt: string,
): { listPrice: number; unitCost: number } {
  const factor = line.factor ?? 1;
  const priced = {
    sellingPrice: Number(product.sellingPrice ?? 0),
    mrp: product.mrp as number | null | undefined,
    mrpPer: product.mrpPer as number | null | undefined,
    previousMrp: product.previousMrp as number | null | undefined,
    previousMrpPer: product.previousMrpPer as number | null | undefined,
    mrpChangedAt: product.mrpChangedAt as string | null | undefined,
  };
  return {
    // A record without a selling price (never written by the app) keeps what the device said.
    listPrice:
      typeof product.sellingPrice === "number" || mrpOf(priced)
        ? saleListPrice(priced, line, opCreatedAt)
        : line.listPrice,
    unitCost: costFor(
      { purchasePrice: Number(product.purchasePrice ?? 0) },
      factor,
    ),
  };
}

/** The product's current list price for one of a level (per line unit). */
const currentListPrice = (product: Record<string, unknown>, factor: number) =>
  listPriceFor(
    {
      sellingPrice: Number(product.sellingPrice ?? 0),
      mrp: product.mrp as number | null | undefined,
      mrpPer: product.mrpPer as number | null | undefined,
    },
    factor,
  );

/**
 * Adds `direction * qty` to each product's stock. One product is one call; several are one bulk
 * write plus one read back (a cart of ten items used to be ten calls one after another, inside
 * the transaction). Returns the updated records, in the order given.
 */
async function moveStock(
  ctx: ServerCtx,
  products: Map<string, StoredDoc>,
  perProduct: Map<string, number>,
  direction: 1 | -1,
  nextSeq: () => number,
): Promise<WireChange[]> {
  const collection = ctx.db.collection<StoredDoc>("products");
  const change = (productId: string, qty: number) => {
    const product = products.get(productId) as StoredDoc;
    return {
      filter: { _id: productId, storeId: ctx.storeId },
      update: {
        $inc: { stock: direction * qty, version: 1 },
        $set: {
          syncSeq: nextSeq(),
          "fieldVersions.stock": product.version + 1,
          updatedAt: later(ctx.opCreatedAt, product.updatedAt),
        },
      },
    };
  };
  if (perProduct.size === 0) return [];
  if (perProduct.size === 1) {
    const [[productId, qty]] = [...perProduct];
    const { filter, update } = change(productId, qty);
    const updated = await collection.findOneAndUpdate(filter, update, {
      returnDocument: "after",
      session: ctx.session,
    });
    return [
      wire("products", updated ?? (products.get(productId) as StoredDoc)),
    ];
  }
  const entries = [...perProduct];
  await collection.bulkWrite(
    entries.map(([productId, qty]) => {
      const { filter, update } = change(productId, qty);
      return { updateOne: { filter, update } };
    }),
    { ordered: true, session: ctx.session },
  );
  const after = new Map(
    (
      await collection
        .find(
          { _id: { $in: entries.map(([id]) => id) }, storeId: ctx.storeId },
          { session: ctx.session },
        )
        .toArray()
    ).map((d) => [d._id, d]),
  );
  return entries.map(([productId]) =>
    wire(
      "products",
      after.get(productId) ?? (products.get(productId) as StoredDoc),
    ),
  );
}

async function liveCustomer(ctx: ServerCtx, id: string | null) {
  if (!id) return null;
  const prepared = ctx.scratch?.get(`customer:${id}`) as StoredDoc | undefined;
  if (prepared) return prepared.deletedAt == null ? prepared : null;
  return ctx.db
    .collection<StoredDoc>("customers")
    .findOne(
      { _id: id, storeId: ctx.storeId, deletedAt: null },
      { session: ctx.session },
    );
}

/**
 * Applies a sale in one transaction: the sale, one stock movement per line, each product's stock,
 * and (when something is owed) the customer's balance plus its ledger entry. Totals are recomputed
 * here from the lines, never taken from the device.
 */
export async function saleCreate(
  ctx: ServerCtx,
  p: CommandPayload<"sale.create">,
): Promise<ApplyResult> {
  const sales = ctx.db.collection<StoredSale>("sales");
  const existing = await sales.findOne({ _id: p.id }, { session: ctx.session });
  if (existing) {
    return existing.storeId === ctx.storeId
      ? { status: "applied", docs: [wire("sales", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };
  }

  const ids = [...new Set(p.lines.map((l) => l.productId))];
  const products = await liveProducts(ctx, ids);

  // A product that is not one of this shop's at all (made up, or another shop's) is refused, as
  // the online path does. One deleted a moment ago still sells, without moving stock.
  const absent = ids.filter((id) => !products.has(id));
  if (
    absent.length > 0 &&
    (await ctx.db
      .collection("products")
      .countDocuments({ _id: { $in: absent }, storeId: ctx.storeId } as never, {
        session: ctx.session,
      })) !== absent.length
  )
    return { status: "rejected", error: "NOT_FOUND" };

  // A line charged above the MRP it says it was priced from contradicts itself: refused, whatever
  // the product looks like now.
  if (p.lines.some(aboveMrp)) return { status: "rejected", error: "ABOVE_MRP" };

  // What an item is listed at and what it costs come from the shop's own records (per line unit).
  const lines = p.lines.map((l) => {
    const product = products.get(l.productId);
    return product
      ? { ...l, ...serverLinePrices(product, l, ctx.opCreatedAt) }
      : l;
  });

  // A line in a level the product does not have (its packs were edited after the sale was rung
  // up) is still a sale that happened: it is kept, priced by its level size, and flagged below.
  const unknownLevel = lines.filter((l) => {
    const product = products.get(l.productId);
    return (
      !!product &&
      (l.factor ?? 1) !== 1 &&
      !levelOfFactor(
        {
          unit: String(product.unit ?? ""),
          packs: product.packs as PackLevel[] | undefined,
        },
        l.factor ?? 1,
      )
    );
  });

  // A line sold at the price the item had until the owner changed it, on a sale rung up before
  // that change, was not an override: the cashier could not have known. It is honoured at the
  // price the customer was charged (the goods have left), and flagged for the owner below. An
  // earlier MRP the line names is honoured by serverLinePrices, and flagged here the same way.
  // The selling-price rule runs for MRP products too: a line with no MRP on it (an older app, or
  // rung up before the product had an MRP) can only be matched by the old selling price, which
  // the server records whenever the MRP moves the derived selling price.
  const stale = new Set<number>();
  lines.forEach((l, index) => {
    const product = products.get(l.productId);
    if (!product) return;
    const factor = l.factor ?? 1;
    if (l.priceRef && l.listPrice !== currentListPrice(product, factor))
      stale.add(index);
    if (
      l.unitPrice !== l.listPrice &&
      typeof product.previousSellingPrice === "number" &&
      product.previousSellingPrice * factor === l.unitPrice &&
      typeof product.priceChangedAt === "string" &&
      product.priceChangedAt > ctx.opCreatedAt
    ) {
      stale.add(index);
      lines[index].listPrice = l.unitPrice;
    }
  });

  // Selling at a price other than the listed one needs its own permission.
  const overridden = lines.filter((l) => l.unitPrice !== l.listPrice);
  // Charged above the MRP the server honours for the line (a line that names no MRP, or one that
  // is neither the product's MRP nor its earlier one). Not refused: an honest offline sale can
  // land here when the MRP changed twice before it synced, and the goods have left. It is kept
  // for the owner to see, apart from ordinary price changes.
  const aboveMrpNow = lines.filter((l) => {
    const product = products.get(l.productId);
    return (
      !!product &&
      !!mrpOf(product as Parameters<typeof mrpOf>[0]) &&
      l.unitPrice > l.listPrice
    );
  });
  if (overridden.length > 0 && !can(ctx.role, "sale.priceOverride"))
    return { status: "rejected", error: "FORBIDDEN" };

  // Store credit can only pay what the customer has paid ahead right now (an offline device may
  // have used credit that was spent elsewhere meanwhile: the rest then simply becomes due).
  const buyer = await liveCustomer(ctx, p.customerId);
  const credit = buyer ? Math.max(0, -Number(buyer.balance ?? 0)) : 0;
  const totals = computeTotals(
    lines,
    p.discount,
    p.tendered,
    Math.min(p.creditUsed, credit),
    p.rounding ?? 0,
    p.taxInclusive ?? true,
  );
  const customer = totals.due + totals.creditUsed > 0 ? buyer : null;
  // What the customer already owed before this sale (জের), for the receipt.
  const previousDue = buyer ? Math.max(0, Number(buyer.balance ?? 0)) : 0;
  const balanceBefore = buyer ? Number(buyer.balance ?? 0) : undefined;
  // The extra kept on their account: never more than what was handed over beyond the bill.
  const toAccount = buyer
    ? Math.min(p.toAccount, Math.max(0, p.tendered - totals.paid))
    : 0;
  const perProduct = qtyByProduct(
    lines.filter((l) => products.has(l.productId)),
  );
  const stockLines = lines
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => products.has(l.productId));

  // One sequence number per record written, reserved up front.
  const count = 1 + stockLines.length + perProduct.size + (customer ? 2 : 0);
  let seq = await allocSeq(ctx.db, ctx.session, ctx.storeId, count);
  const docs: WireChange[] = [];

  const sale: StoredSale = {
    _id: p.id,
    storeId: ctx.storeId,
    invoiceNo: p.invoiceNo,
    customerId: p.customerId,
    customerName: p.customerName,
    customerPhone: p.customerPhone,
    ...derivedSearchFields("sales", {
      invoiceNo: p.invoiceNo,
      customerName: p.customerName,
      customerPhone: p.customerPhone,
    }),
    subtotal: totals.subtotal,
    discount: totals.discount,
    total: totals.total,
    ...(totals.rounding ? { rounding: totals.rounding } : {}),
    ...(totals.taxes.length > 0
      ? {
          tax: totals.tax,
          taxes: totals.taxes,
          taxInclusive: p.taxInclusive ?? true,
        }
      : {}),
    creditUsed: totals.creditUsed,
    tendered: p.tendered,
    ...(previousDue > 0 ? { previousDue } : {}),
    ...(balanceBefore !== undefined ? { balanceBefore } : {}),
    ...(toAccount > 0 ? { toAccount } : {}),
    paid: totals.paid,
    due: totals.due,
    paymentMethod: p.paymentMethod,
    notes: p.notes,
    status: "active",
    itemCount: lines.length,
    items: lines.map((l, index) => ({
      id: saleRecordIds.item(p.id, index),
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      // Kept only when they say something, so a grocery sale is stored exactly as before.
      ...((l.factor ?? 1) !== 1 ? { factor: l.factor } : {}),
      ...(l.priceRef ? { priceRef: l.priceRef } : {}),
      listPrice: l.listPrice,
      unitPrice: l.unitPrice,
      unitCost: l.unitCost,
      discount: l.discount,
      lineTotal: lineAmount(l),
      ...(l.taxRate ? { taxRate: l.taxRate, taxName: l.taxName } : {}),
    })),
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
    syncSeq: seq++,
  };
  await sales.insertOne(sale, { session: ctx.session });
  docs.push(wire("sales", sale));

  if (stockLines.length > 0) {
    const movements: StoredMovement[] = stockLines.map(({ l, index }) => ({
      _id: saleRecordIds.movement(p.id, index),
      storeId: ctx.storeId,
      productId: l.productId,
      type: "sale",
      // Stock is counted in base units: 2 strips of 10 take 20 tablets off the shelf.
      qtyDelta: -stockQty(l),
      note: "",
      refType: "sale",
      refId: p.id,
      createdAt: ctx.opCreatedAt,
      updatedAt: ctx.opCreatedAt,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: 1,
      syncSeq: seq++,
    }));
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
  }

  docs.push(...(await moveStock(ctx, products, perProduct, -1, () => seq++)));

  if (customer) {
    const updated = await ctx.db
      .collection<StoredDoc>("customers")
      .findOneAndUpdate(
        { _id: customer._id, storeId: ctx.storeId },
        {
          $inc: { balance: totals.due + totals.creditUsed, version: 1 },
          $set: {
            syncSeq: seq++,
            "fieldVersions.balance": customer.version + 1,
            updatedAt: later(ctx.opCreatedAt, customer.updatedAt),
          },
        },
        { returnDocument: "after", session: ctx.session },
      );
    docs.push(wire("customers", updated ?? customer));

    const entry: StoredLedger = {
      _id: saleRecordIds.ledger(p.id),
      storeId: ctx.storeId,
      partyType: "customer",
      partyId: customer._id,
      amountDelta: totals.due + totals.creditUsed,
      refType: "sale",
      refId: p.id,
      note: p.invoiceNo,
      createdAt: ctx.opCreatedAt,
      updatedAt: ctx.opCreatedAt,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: 1,
      syncSeq: seq++,
    };
    await ctx.db
      .collection<StoredLedger>("ledgerEntries")
      .insertOne(entry, { session: ctx.session });
    docs.push(wire("ledgerEntries", entry));
  }

  if (stale.size > 0) {
    await writeAudit(ctx, {
      action: "sale.stalePrice",
      entity: "sale",
      entityId: p.id,
      newValue: [...stale].map((index) => ({
        productId: lines[index].productId,
        unitPrice: lines[index].unitPrice,
        currentPrice: products.get(lines[index].productId)?.sellingPrice,
        ...((lines[index].factor ?? 1) !== 1
          ? { factor: lines[index].factor }
          : {}),
        ...(lines[index].priceRef ? { priceRef: lines[index].priceRef } : {}),
      })),
    });
  }
  if (unknownLevel.length > 0) {
    await writeAudit(ctx, {
      action: "sale.unknownLevel",
      entity: "sale",
      entityId: p.id,
      newValue: unknownLevel.map((l) => ({
        productId: l.productId,
        unit: l.unit,
        factor: l.factor,
      })),
    });
  }
  if (aboveMrpNow.length > 0) {
    await writeAudit(ctx, {
      action: "sale.aboveMrp",
      entity: "sale",
      entityId: p.id,
      newValue: aboveMrpNow.map((l) => ({
        productId: l.productId,
        factor: l.factor ?? 1,
        listPrice: l.listPrice,
        unitPrice: l.unitPrice,
        ...(l.priceRef ? { priceRef: l.priceRef } : {}),
      })),
    });
  }
  if (overridden.length > 0) {
    await writeAudit(ctx, {
      action: "sale.priceOverride",
      entity: "sale",
      entityId: p.id,
      newValue: overridden.map((l) => ({
        productId: l.productId,
        listPrice: l.listPrice,
        unitPrice: l.unitPrice,
      })),
    });
  }
  // The extra kept on the account is an ordinary payment, in the same transaction.
  if (toAccount > 0 && p.customerId) {
    const payment = await paymentCreate(ctx, "customer", {
      id: saleRecordIds.payment(p.id),
      partyId: p.customerId,
      amount: toAccount,
      method: p.paymentMethod,
      note: p.invoiceNo,
    });
    if (payment.status === "applied") docs.push(...payment.docs);
  }
  return { status: "applied", docs };
}

/** Cancels a sale by adding reversing records, never by editing or deleting history. */
export async function saleVoid(
  ctx: ServerCtx,
  p: CommandPayload<"sale.void">,
): Promise<ApplyResult> {
  const sales = ctx.db.collection<StoredSale>("sales");
  const sale = await sales.findOne(
    { _id: p.saleId, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!sale) return { status: "rejected", error: "NOT_FOUND" };
  if (sale.status === "voided")
    return { status: "applied", docs: [wire("sales", sale)] }; // already done

  // Goods already brought back by returns are in stock again, and money already taken off the
  // customer's due is not owed any more: cancelling the sale reverses only what is left.
  const earlierReturns = await ctx.db
    .collection<EarlierReturn>("returns")
    .find(
      {
        storeId: ctx.storeId,
        kind: "sale",
        refId: sale._id,
        status: { $ne: "voided" },
      } as never,
      { session: ctx.session },
    )
    .toArray();
  // Once anything has come back, the rest also comes back as a return (it keeps stock, dues and
  // cash right and every figure in the reports adding up); a cancellation would reverse it twice.
  if (earlierReturns.length > 0)
    return { status: "rejected", error: "HAS_RETURNS" };
  const restocked = new Map<number, number>();
  // What the sale put on the customer's balance: its due, and the store credit it used up.
  const dueLeft = sale.due + (sale.creditUsed ?? 0);

  const products = await liveProducts(ctx, [
    ...new Set(sale.items.map((i) => i.productId)),
  ]);
  const stockItems = sale.items
    .map((item, index) => ({
      item,
      index,
      // In base units: a strip line puts its tablets back.
      qty: stockQty(item) - (restocked.get(index) ?? 0),
    }))
    .filter(({ item, qty }) => qty > 0 && products.has(item.productId));
  const perProduct = qtyByProduct(
    stockItems.map(({ item, qty }) => ({ productId: item.productId, qty })),
  );
  const customer =
    dueLeft > 0 ? await liveCustomer(ctx, sale.customerId) : null;

  const count = 1 + stockItems.length + perProduct.size + (customer ? 2 : 0);
  let seq = await allocSeq(ctx.db, ctx.session, ctx.storeId, count);
  const docs: WireChange[] = [];

  const voided = await sales.findOneAndUpdate(
    { _id: sale._id, storeId: ctx.storeId },
    {
      $inc: { version: 1 },
      $set: {
        status: "voided",
        voidedAt: ctx.opCreatedAt,
        voidReason: p.reason,
        voidedBy: ctx.actorUserId,
        syncSeq: seq++,
        updatedAt: later(ctx.opCreatedAt, sale.updatedAt),
      },
    },
    { returnDocument: "after", session: ctx.session },
  );
  docs.push(wire("sales", voided ?? sale));

  if (stockItems.length > 0) {
    const movements: StoredMovement[] = stockItems.map(
      ({ item, index, qty }) => ({
        _id: saleRecordIds.voidMovement(sale._id, index),
        storeId: ctx.storeId,
        productId: item.productId,
        type: "sale_return",
        qtyDelta: qty,
        note: sale.invoiceNo,
        refType: "sale_void",
        refId: sale._id,
        createdAt: ctx.opCreatedAt,
        updatedAt: ctx.opCreatedAt,
        createdBy: ctx.actorUserId,
        deviceId: ctx.deviceId,
        version: 1,
        syncSeq: seq++,
      }),
    );
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
  }

  docs.push(...(await moveStock(ctx, products, perProduct, 1, () => seq++)));

  if (customer) {
    const updated = await ctx.db
      .collection<StoredDoc>("customers")
      .findOneAndUpdate(
        { _id: customer._id, storeId: ctx.storeId },
        {
          $inc: { balance: -dueLeft, version: 1 },
          $set: {
            syncSeq: seq++,
            "fieldVersions.balance": customer.version + 1,
            updatedAt: later(ctx.opCreatedAt, customer.updatedAt),
          },
        },
        { returnDocument: "after", session: ctx.session },
      );
    docs.push(wire("customers", updated ?? customer));

    const entry: StoredLedger = {
      _id: saleRecordIds.voidLedger(sale._id),
      storeId: ctx.storeId,
      partyType: "customer",
      partyId: customer._id,
      amountDelta: -dueLeft,
      refType: "sale_void",
      refId: sale._id,
      note: sale.invoiceNo,
      createdAt: ctx.opCreatedAt,
      updatedAt: ctx.opCreatedAt,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: 1,
      syncSeq: seq++,
    };
    await ctx.db
      .collection<StoredLedger>("ledgerEntries")
      .insertOne(entry, { session: ctx.session });
    docs.push(wire("ledgerEntries", entry));
  }

  // The extra this sale kept on the customer's account is a payment of its own: it is cancelled
  // too when asked (the sale is already marked cancelled above, so the payment may go).
  if (p.voidPayment) {
    const linked = await ctx.db
      .collection<{ _id: string; status?: string }>("payments")
      .findOne(
        { _id: saleRecordIds.payment(sale._id), storeId: ctx.storeId } as never,
        { session: ctx.session, projection: { status: 1 } },
      );
    if (linked && linked.status !== "voided") {
      const result = await paymentVoid(ctx, {
        id: linked._id,
        reason: p.reason,
      });
      if (result.status === "applied") docs.push(...result.docs);
    }
  }

  await writeAudit(ctx, {
    action: "sale.void",
    entity: "sale",
    entityId: sale._id,
    oldValue: { status: "active", total: sale.total },
    newValue: { status: "voided", reason: p.reason },
  });
  return { status: "applied", docs };
}
