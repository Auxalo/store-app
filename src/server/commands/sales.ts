import { can } from "@/auth/permissions";
import type { CommandPayload } from "@/commands/definitions";
import {
  type AllocationPart,
  allocationsUnitCost,
  allocCost,
  avgCost,
  batchFitsLevel,
  batchIdentity,
  batchIdFor,
  batchKey,
  levelBase,
  resolveBatchId,
} from "@/lib/batches";
import { batchRecalled, type RxClass, stricterRx } from "@/lib/catalog";
import { lineClearanceBp } from "@/lib/clearance";
import {
  allowedDiscountBp,
  capApplies,
  capCheck,
  customerBpAtSale,
  customerBpOf,
} from "@/lib/discount-cap";
import { isExpired } from "@/lib/expiry";
import {
  aboveMrp,
  costFor,
  levelOfFactor,
  levelPrice,
  listPriceFor,
  mrpOf,
  type PackLevel,
  type PriceRef,
  priceCeiling,
  saleListPrice,
  stockQty,
} from "@/lib/packs";
import type { EarlierReturn } from "@/lib/refund";
import {
  type RxBlock,
  rxKeyOf,
  rxNeed,
  rxProblems,
  rxRecordId,
  rxRecordOf,
  SALE_FLAG_CAP_EXCEEDED,
  serverRxFlags,
} from "@/lib/rx";
import {
  computeTotals,
  lineAmount,
  qtyByProduct,
  saleRecordIds,
} from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { pharmacyGateForSale } from "../pharmacy-gate";
import { allocSeq, allocSeqWithStore, type StoreFlag } from "../sync/txn";
import {
  BatchWriter,
  clearanceAtSale,
  comparePerBase,
  loadBatches,
  purchasePriceOf,
  type StoredBatch,
  storeDay,
} from "./batches";
import type { StoredDoc } from "./master-data";
import { toWire } from "./master-data";
import { counterPhSnapshots, counterRules } from "./medicines";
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
  /** The batches (and pool) its base units came from (pharmacy); absent on every grocery line. */
  batches?: AllocationPart[];
  /** A medicine's register snapshot at the time of sale: class and generic (plan §4.7). */
  ph?: { rx: RxClass | string; gen: string };
  /** A note printed under the line ("Napa-র বদলে": added in place of another medicine). */
  lineNote?: string;
  /** The batch clearance share (bp) its discount carries: policy, not the cashier's (plan §8.4). */
  clearanceBp?: number;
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
  /** What the server noticed when it arrived (expiredBatch, staleMrp, ...): never a refusal. */
  flags?: string[];
  /** It captured a prescription (`rxRecords/${id}:rx`): a cancellation releases it. */
  hasRx?: boolean;
  /** An exchange (plan §8.7): the customer return made together with this sale. */
  exchangeOf?: string;
  syncSeq: number;
}

/** A prescription record as stored (src/lib/rx.ts rxRecordOf, plus the sync bookkeeping). */
interface StoredRxRecord extends Omit<ReturnType<typeof rxRecordOf>, "id"> {
  _id: string;
  storeId: string;
  flags?: string[];
  voided?: boolean;
  deviceId: string;
  updatedAt: string;
  version: number;
  syncSeq: number;
}

/** Why an online sale is refused at the counter's rules (nothing has left the shop yet). */
export const SALE_RX_ERRORS = {
  narcoticLicence: "NARCOTIC_LICENCE",
  rx: "RX_REQUIRED",
  reused: "RX_REUSED",
  cap: "DISCOUNT_CAP",
} as const;

/**
 * The customer return an exchange's sale is linked to (plan §8.7): this shop's own, not cancelled,
 * and not made with another sale. One read, only for an exchange. Null: no link to keep.
 */
async function exchangeReturn(
  ctx: ServerCtx,
  returnId: string,
  saleId: string,
): Promise<string | null> {
  const ret = await ctx.db
    .collection<{
      _id: string;
      kind: string;
      status?: string;
      exchangeSaleId?: string | null;
    }>("returns")
    .findOne({ _id: returnId, storeId: ctx.storeId } as never, {
      session: ctx.session,
      projection: { kind: 1, status: 1, exchangeSaleId: 1 },
    });
  return ret &&
    ret.kind === "sale" &&
    ret.status !== "voided" &&
    (!ret.exchangeSaleId || ret.exchangeSaleId === saleId)
    ? ret._id
    : null;
}

/** Another live sale already used this prescription (one read, only for a narcotic with a key). */
async function rxUsedElsewhere(
  ctx: ServerCtx,
  key: string | undefined,
  saleId: string,
): Promise<boolean> {
  if (!key) return false;
  const found = await ctx.db.collection<StoredRxRecord>("rxRecords").findOne(
    {
      storeId: ctx.storeId,
      rxKey: key,
      saleId: { $ne: saleId },
      voided: { $ne: true },
    },
    { session: ctx.session, projection: { _id: 1 } },
  );
  return !!found;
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

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** What a sold line's batch parts say about each batch, for the receipt and for returns. */
function describedPart(
  part: { batchId: string | null; qty: number },
  batch: StoredBatch | undefined,
): AllocationPart {
  if (!part.batchId || !batch) return { batchId: null, qty: part.qty };
  return {
    batchId: part.batchId,
    qty: part.qty,
    batchNo: batch.batchNo,
    expiry: batch.expiry,
    ...(typeof batch.mrp === "number" && batch.mrp > 0
      ? { mrp: batch.mrp, mrpPer: batch.mrpPer ?? 1 }
      : {}),
  };
}

/** The batch side of a pushed sale: where each line's base units come from, as the server takes it. */
interface SaleBatches {
  writer: BatchWriter;
  /** Per line index: its parts (adding up to exactly qty × factor). */
  parts: Map<number, AllocationPart[]>;
  /** Lines charged above their batch's list price, flagged instead of refused (N10). */
  flaggedAbove: Set<number>;
  /** Lines priced from a batch (their list price is that batch's level price). */
  batchPriced: Set<number>;
  flags: Set<string>;
  audits: Array<Parameters<typeof writeAudit>[1]>;
}

/**
 * Takes a pushed sale's batch allocations as the device made them (the goods have left: nothing
 * here refuses). One read for every batch named. A batch the server has not heard of yet becomes a
 * stub when its id is this shop's for what the allocation says; any other unknown id, or a batch of
 * another product, goes to the pool (audited). Allocations that do not add up to the line are put
 * right through the pool and the sale is flagged. Lines are then priced from their batch (N5/N10)
 * and costed at each batch's average.
 */
async function takeSaleBatches(
  ctx: ServerCtx,
  sale: { id: string },
  lines: Array<{
    productId: string;
    qty: number;
    factor?: number;
    unitPrice: number;
    listPrice: number;
    unitCost: number;
    priceRef?: PriceRef | null;
    batches?: Array<{
      batchId: string | null;
      qty: number;
      batchNo?: string;
      expiry?: string;
      mrp?: number;
      mrpPer?: number;
    }>;
  }>,
  products: Map<string, StoredDoc>,
): Promise<SaleBatches | null> {
  const batched = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => !!l.batches?.length && products.has(l.productId));
  if (batched.length === 0) return null;

  const named = new Set<string>();
  for (const { l } of batched) {
    for (const a of l.batches ?? []) if (a.batchId) named.add(a.batchId);
    if (l.priceRef?.batchId) named.add(l.priceRef.batchId);
  }
  const known = await loadBatches(ctx, named);
  // A batch merged into one this sale did not name (rare): read those too.
  const targets = [...known.values()]
    .map((b) => b.mergedInto)
    .filter((id): id is string => !!id && !known.has(id));
  if (targets.length > 0)
    for (const [id, b] of await loadBatches(ctx, targets)) known.set(id, b);

  const writer = new BatchWriter(ctx, known);
  const result: SaleBatches = {
    writer,
    parts: new Map(),
    flaggedAbove: new Set(),
    batchPriced: new Set(),
    flags: new Set(),
    audits: [],
  };
  const saleDay = await storeDay(ctx);
  if (ctx.clockSkew) result.flags.add("clockSkew");
  const toPool = (
    productId: string,
    batchId: string,
    why: "otherProduct" | "unknown",
  ) =>
    result.audits.push({
      action: "sale.batchToPool",
      entity: "sale",
      entityId: sale.id,
      newValue: { productId, batchId, why },
    });

  for (const { l, i } of batched) {
    const product = products.get(l.productId) as StoredDoc;
    const need = stockQty(l);
    const parts: Array<{ batchId: string | null; qty: number }> = [];
    for (const a of l.batches ?? []) {
      if (!(a.qty > 0)) continue;
      let id: string | null = a.batchId
        ? resolveBatchId(a.batchId, known)
        : null;
      if (id) {
        const batch = writer.get(id);
        if (batch && batch.productId !== l.productId) {
          toPool(l.productId, id, "otherProduct");
          id = null;
        } else if (!batch) {
          const expiry = a.expiry && YMD.test(a.expiry) ? a.expiry : null;
          const key = expiry
            ? batchIdentity({ batchNo: a.batchNo ?? "", expiry })
            : null;
          if (key && batchIdFor(ctx.storeId, l.productId, key) === id)
            writer.upsert({
              productId: l.productId,
              key,
              batchNo: a.batchNo ?? "",
              expiry: expiry as string,
              mrp: a.mrp,
              mrpPer: a.mrpPer,
              receivedAt: saleDay,
              stub: true,
            });
          else {
            toPool(l.productId, id, "unknown");
            id = null;
          }
        }
        const now = id ? writer.get(id) : undefined;
        if (now && isExpired(now.expiry, saleDay))
          result.flags.add("expiredBatch");
        // A box line from a batch bought in another box size (§4b): the device would have refused
        // it; the goods have left, so it is only flagged.
        if (
          now &&
          !batchFitsLevel(
            { packs: product.packs as PackLevel[] | undefined },
            now,
            l.factor ?? 1,
          )
        )
          result.flags.add("boxSize");
      }
      parts.push({ batchId: id, qty: a.qty });
    }
    // The parts must be exactly the line: the rest from the pool, or the excess taken off the end.
    let sum = parts.reduce((n, p) => n + p.qty, 0);
    if (sum !== need) {
      result.flags.add("allocMismatch");
      if (sum < need) parts.push({ batchId: null, qty: need - sum });
      while (sum > need && parts.length > 0) {
        const last = parts[parts.length - 1];
        const cut = Math.min(last.qty, sum - need);
        last.qty -= cut;
        sum -= cut;
        if (last.qty === 0) parts.pop();
      }
    }
    for (const p of parts) if (p.batchId) writer.move(p.batchId, -p.qty);
    result.parts.set(
      i,
      parts.map((p) =>
        describedPart(p, p.batchId ? writer.get(p.batchId) : undefined),
      ),
    );

    // Cost: each part at its batch's average (before this sale), the pool at the purchase price.
    const fallback = purchasePriceOf(product);
    l.unitCost = allocationsUnitCost(parts, l.qty, (batchId, qty) => {
      const batch = batchId ? known.get(batchId) : undefined;
      return allocCost(batch ? avgCost(batch, fallback) : fallback, qty);
    });

    // Price: from the batch the line says it was priced from (N5). Its MRP now, or the one it had
    // before the last change, is honoured; anything else is flagged, never refused (N10).
    const ref = l.priceRef;
    const refBatch = ref?.batchId
      ? writer.get(resolveBatchId(ref.batchId, known))
      : undefined;
    if (!ref || !refBatch || refBatch.productId !== l.productId) continue;
    const factor = l.factor ?? 1;
    const base = levelBase(
      { packs: product.packs as PackLevel[] | undefined },
      refBatch,
      factor,
    );
    const current = mrpOf(refBatch);
    const isCurrent =
      !!current && ref.mrp === current.mrp && ref.mrpPer === current.mrpPer;
    const isPrevious =
      ref.mrp === refBatch.previousMrp &&
      ref.mrpPer === (refBatch.previousMrpPer ?? 1);
    result.batchPriced.add(i);
    if (
      typeof refBatch.mrpMax === "number" &&
      comparePerBase(ref, {
        mrp: refBatch.mrpMax,
        mrpPer: current?.mrpPer ?? 1,
      }) > 0
    )
      result.flags.add("aboveMrp");
    const refPrice = levelPrice(ref.mrp, ref.mrpPer, base);
    if (isCurrent || isPrevious || refBatch.stub) {
      l.listPrice = refPrice;
      if (!isCurrent && !refBatch.stub) result.flags.add("staleMrp");
    } else {
      // An MRP the batch has had before the last two changes (or never): the line was priced from
      // what the phone knew. Its own price is honoured when the batch is dearer now (it was not a
      // discount); a line dearer than the batch now is flagged above (N10). Never refused.
      const now = current
        ? levelPrice(current.mrp, current.mrpPer, base)
        : refPrice;
      l.listPrice = Math.min(refPrice, now);
      if (!result.flags.has("aboveMrp")) result.flags.add("staleMrp");
    }
    if (l.unitPrice > l.listPrice) result.flaggedAbove.add(i);
  }
  return result;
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

  // Pharmacy: where each line's base units come from (its batches), its cost from them, and its
  // list price from the batch it was priced from. Nothing for a grocery sale (no line has batches).
  const batches = await takeSaleBatches(ctx, p, lines, products);

  // A batch's clearance discount (plan §8.4, row 101): the share a line says it carries, at most
  // the lowest clearance of the batches it comes from on the day of the sale. It is policy, so the
  // cashier cap below does not count it; a line without one is left as it is.
  const clearanceOf = new Map<number, number>();
  if (batches && lines.some((l) => l.clearanceBp)) {
    const day = await storeDay(ctx);
    lines.forEach((l, index) => {
      if (!l.clearanceBp) return;
      const parts = batches.parts.get(index) ?? [];
      const byId = new Map(
        parts.flatMap((part) => {
          const b = part.batchId ? batches.writer.get(part.batchId) : undefined;
          return b
            ? [
                [
                  b._id,
                  {
                    expiry: b.expiry,
                    clearance: ctx.prepared
                      ? b.clearance
                      : clearanceAtSale(b, ctx.opCreatedAt),
                  },
                ] as const,
              ]
            : [];
        }),
      );
      const bp = Math.min(l.clearanceBp, lineClearanceBp(parts, byId, day));
      if (bp > 0) clearanceOf.set(index, bp);
    });
  }

  // An exchange names the customer return made with it. Online an unknown one is refused; a phone's
  // sale has happened, so it is kept without the link.
  const exchangeOf = p.exchangeOf
    ? await exchangeReturn(ctx, p.exchangeOf, p.id)
    : null;
  if (p.exchangeOf && !exchangeOf && ctx.prepared)
    return { status: "rejected", error: "NOT_FOUND" };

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
    // (A line priced from a batch is checked against that batch, in takeSaleBatches.)
    if (
      l.priceRef &&
      !batches?.batchPriced.has(index) &&
      l.listPrice !== currentListPrice(product, factor)
    )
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

  // A phone's sale charged exactly the level price of the MRP it names (never above it: ABOVE_MRP
  // above) was priced from what the phone knew; the MRP has moved since (a purchase, another
  // phone), perhaps more than once. The goods have left: kept at that price, flagged for the owner,
  // never refused (N10). Online (prepared) sales are priced on the server and get no such grace.
  const staleRef = new Set<number>();
  if (!ctx.prepared)
    lines.forEach((l, index) => {
      if (
        !products.has(l.productId) ||
        !l.priceRef ||
        batches?.batchPriced.has(index) ||
        l.unitPrice === l.listPrice ||
        l.unitPrice !== priceCeiling(l)
      )
        return;
      staleRef.add(index);
      stale.add(index);
      // Dearer now: the line's own price is its list price (it was not a discount). Cheaper now:
      // the list price stays, and the line shows among those charged above the MRP below.
      if (l.unitPrice < l.listPrice) lines[index].listPrice = l.unitPrice;
    });

  // Selling at a price other than the listed one needs its own permission.
  // (A line charged above its batch's price is flagged for the owner instead: N10.)
  const overridden = lines.filter(
    (l, index) =>
      l.unitPrice !== l.listPrice &&
      !batches?.flaggedAbove.has(index) &&
      !staleRef.has(index),
  );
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

  // One sequence number per record written, reserved up front (a line taken from several batches
  // writes one movement per batch).
  const movementCount = stockLines.reduce(
    (n, { index }) => n + (batches?.parts.get(index)?.length ?? 1),
    0,
  );
  // A captured prescription is written with the sale (pharmacy data: the shop's flag in the same
  // write, so its pulls include it from now on).
  const rx: RxBlock | undefined = p.rx;
  const count =
    1 +
    movementCount +
    (batches?.writer.size ?? 0) +
    perProduct.size +
    (customer ? 2 : 0) +
    (rx ? 1 : 0);
  const storeFlags: StoreFlag[] = [...(batches?.writer.flags ?? [])];
  if (rx && !storeFlags.includes("hasPharmacyData"))
    storeFlags.push("hasPharmacyData");
  const allocated = await allocSeqWithStore(
    ctx.db,
    ctx.session,
    ctx.storeId,
    count,
    storeFlags,
  );
  let seq = allocated.seq;
  const docs: WireChange[] = [];
  const flags = batches ? [...batches.flags] : [];

  // The counter's rules (pharmacy, plan §8.4, §8.5), from the policy and licences mirrored on the
  // store (read by the counter write above: nothing more is read). Online, nothing has left the
  // shop: a break refuses the sale (the transaction is rolled back). A phone's sale is kept and
  // flagged (N10). A grocery sale has no `ph` line, no prescription and no gate: nothing applies.
  const rxGate = await pharmacyGateForSale(
    ctx.db,
    ctx.session,
    ctx.storeId,
    allocated.store,
  );
  // A phone's sale keeps the snapshots its lines were sold with; its flags are worked out from the
  // stricter of each line's and the shop's own class now (a device that sent a looser one, or none,
  // is still flagged). One read of the medicines' pharmacy records, only in a pharmacy and only for
  // a sale with medicines; online the lines already carry the shop's own (prepare).
  const pushedMedicines = ctx.prepared
    ? []
    : [...products.values()]
        .filter((d) => d.trackBatch === true)
        .map((d) => d._id);
  const own =
    pushedMedicines.length > 0 && allocated.store.businessType === "pharmacy"
      ? await counterPhSnapshots(ctx, pushedMedicines)
      : null;
  const rxLines = own
    ? lines.map((l) => {
        const mine = own.ph.get(l.productId);
        if (!mine) return l;
        return {
          ...l,
          ph: {
            rx: stricterRx(
              (l.ph?.rx as RxClass | undefined) || undefined,
              mine.rx as RxClass,
            ),
            gen: l.ph?.gen ?? mine.gen,
          },
        };
      })
    : lines;
  const need = rxNeed(rxLines, rxGate.rx);
  const rxKey = rx ? rxKeyOf(rx) : undefined;
  const reused = need.narcotic && (await rxUsedElsewhere(ctx, rxKey, p.id));
  const rxFlags =
    need.kinds.length > 0 || rx
      ? serverRxFlags(rxLines, rx, rxGate, reused)
      : [];
  // The cashier cap is a pharmacy's (a grocery's cashiers give what they give, as before).
  const capGate = allocated.store.businessType === "pharmacy" ? rxGate : null;
  const cap =
    capGate && capApplies(ctx.role)
      ? capCheck(
          clearanceOf.size > 0
            ? lines.map((l, index) => ({
                ...l,
                exemptBp: clearanceOf.get(index),
              }))
            : lines,
          p.discount,
          allowedDiscountBp({
            cashierMaxDiscountBp: capGate.cashierMaxDiscountBp,
            defaultDiscountBp: capGate.defaultDiscountBp,
            // Online: the customer as they are. A phone's sale: as they were when it was made.
            customerBp: ctx.prepared
              ? customerBpOf(buyer?.discountBp)
              : customerBpAtSale(buyer, p.customerBp, ctx.opCreatedAt),
          }),
        )
      : null;
  if (ctx.prepared) {
    const problems = rxProblems(need, rx, rxGate);
    if (problems.includes("narcoticLicence"))
      return { status: "rejected", error: SALE_RX_ERRORS.narcoticLicence };
    if (problems.length > 0)
      return { status: "rejected", error: SALE_RX_ERRORS.rx };
    if (reused) return { status: "rejected", error: SALE_RX_ERRORS.reused };
    if (cap && !cap.ok)
      return { status: "rejected", error: SALE_RX_ERRORS.cap };
  }
  for (const f of rxFlags) if (!flags.includes(f)) flags.push(f);
  if (cap && !cap.ok) flags.push(SALE_FLAG_CAP_EXCEEDED);
  if (staleRef.size > 0 && !flags.includes("staleMrp")) flags.push("staleMrp");
  // A medicine the catalog bans (or a batch it recalls), sold while the device did not know yet:
  // kept and flagged, never refused (N10). Online sales were refused in prepare already. Nothing
  // is read for a grocery sale (no medicine), nor while the catalog bans and recalls nothing.
  if (!ctx.prepared) {
    const rules = await counterRules(ctx, pushedMedicines, own?.records);
    for (const [index, l] of lines.entries()) {
      const rule = rules.get(l.productId);
      if (!rule) continue;
      if (rule.rule === "banned" && !flags.includes("bannedItem"))
        flags.push("bannedItem");
      if (
        rule.rule === "recalledBatches" &&
        !flags.includes("recalledBatch") &&
        (batches?.parts.get(index) ?? []).some((part) => {
          const b = part.batchId
            ? batches?.writer.get(part.batchId)
            : undefined;
          return (
            !!b &&
            batchRecalled(
              { status: "recalled", recallBatchKeys: rule.recallBatchKeys },
              b.batchKey,
              batchKey,
            )
          );
        })
      )
        flags.push("recalledBatch");
    }
  }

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
      ...(batches?.parts.has(index)
        ? { batches: batches.parts.get(index) }
        : {}),
      listPrice: l.listPrice,
      unitPrice: l.unitPrice,
      unitCost: l.unitCost,
      discount: l.discount,
      lineTotal: lineAmount(l),
      ...(l.taxRate ? { taxRate: l.taxRate, taxName: l.taxName } : {}),
      // A medicine's register snapshot (a malformed one was dropped by the payload schema).
      ...(l.ph ? { ph: { rx: l.ph.rx, gen: l.ph.gen } } : {}),
      ...(l.lineNote?.trim() ? { lineNote: l.lineNote.trim() } : {}),
      ...(clearanceOf.has(index)
        ? { clearanceBp: clearanceOf.get(index) }
        : {}),
    })),
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
    ...(flags.length > 0 ? { flags } : {}),
    ...(rx ? { hasRx: true } : {}),
    ...(exchangeOf ? { exchangeOf } : {}),
    syncSeq: seq++,
  };
  await sales.insertOne(sale, { session: ctx.session });
  docs.push(wire("sales", sale));

  // The prescription it captured (whatever kind of shop it is now: plan §8.5), with the flags that
  // are about it.
  if (rx) {
    const { id: recordId, ...fields } = rxRecordOf({
      id: p.id,
      invoiceNo: p.invoiceNo,
      createdBy: ctx.actorUserId,
      createdAt: ctx.opCreatedAt,
      rx,
      lines: sale.items,
    });
    const record: StoredRxRecord = {
      _id: recordId,
      storeId: ctx.storeId,
      ...fields,
      ...(rxFlags.length > 0 ? { flags: rxFlags } : {}),
      deviceId: ctx.deviceId,
      updatedAt: ctx.opCreatedAt,
      version: 1,
      syncSeq: seq++,
    };
    await ctx.db
      .collection<StoredRxRecord>("rxRecords")
      .insertOne(record, { session: ctx.session });
    docs.push(wire("rxRecords", record));
  }

  if (stockLines.length > 0) {
    const movement = (
      id: string,
      productId: string,
      qtyDelta: number,
      batchId: string | null,
    ): StoredMovement => ({
      _id: id,
      storeId: ctx.storeId,
      productId,
      type: "sale",
      qtyDelta,
      note: "",
      refType: "sale",
      refId: p.id,
      ...(batchId ? { batchId } : {}),
      createdAt: ctx.opCreatedAt,
      updatedAt: ctx.opCreatedAt,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: 1,
      syncSeq: seq++,
    });
    const movements: StoredMovement[] = stockLines.flatMap(({ l, index }) => {
      const parts = batches?.parts.get(index);
      // Stock is counted in base units: 2 strips of 10 take 20 tablets off the shelf.
      if (!parts)
        return [
          movement(
            saleRecordIds.movement(p.id, index),
            l.productId,
            -stockQty(l),
            null,
          ),
        ];
      // One movement per batch the line was taken from (`:m${i}.${k}` when there are several).
      return parts.map((part, k) =>
        movement(
          saleRecordIds.allocMovement(p.id, index, k, parts.length),
          l.productId,
          -part.qty,
          part.batchId,
        ),
      );
    });
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
  }

  // Batches before the products: they take the lower sequence numbers.
  if (batches) docs.push(...(await batches.writer.write(() => seq++)));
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

  if (flags.length > 0)
    await writeAudit(ctx, {
      action: "sale.flags",
      entity: "sale",
      entityId: p.id,
      newValue: { flags },
    });
  for (const entry of batches?.audits ?? []) await writeAudit(ctx, entry);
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
  // A line taken from batches goes back to each of them (a batch merged since: to the one it was
  // merged into). Nothing for a grocery sale.
  const batched = stockItems.filter(({ item }) => !!item.batches?.length);
  let writer: BatchWriter | null = null;
  if (batched.length > 0) {
    const named = batched.flatMap(({ item }) =>
      (item.batches ?? []).flatMap((b) => (b.batchId ? [b.batchId] : [])),
    );
    const known = await loadBatches(ctx, named);
    const targets = [...known.values()]
      .map((b) => b.mergedInto)
      .filter((id): id is string => !!id && !known.has(id));
    if (targets.length > 0)
      for (const [id, b] of await loadBatches(ctx, targets)) known.set(id, b);
    writer = new BatchWriter(ctx, known);
  }
  const partsOf = (item: StoredSaleItem) =>
    (item.batches ?? []).map((b) => {
      const id =
        b.batchId && writer ? resolveBatchId(b.batchId, writer.known) : null;
      return { batchId: id && writer?.known.has(id) ? id : null, qty: b.qty };
    });
  for (const { item } of batched)
    for (const part of partsOf(item))
      if (part.batchId) writer?.move(part.batchId, part.qty);
  const movementCount = stockItems.reduce(
    (n, { item }) => n + (item.batches?.length || 1),
    0,
  );
  const customer =
    dueLeft > 0 ? await liveCustomer(ctx, sale.customerId) : null;

  const count =
    1 +
    movementCount +
    (writer?.size ?? 0) +
    perProduct.size +
    (customer ? 2 : 0) +
    (sale.hasRx ? 1 : 0);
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

  // Its prescription is released (kept for the registers, marked `voided`).
  if (sale.hasRx) {
    const record = await ctx.db
      .collection<StoredRxRecord>("rxRecords")
      .findOneAndUpdate(
        { _id: rxRecordId(sale._id), storeId: ctx.storeId },
        {
          $inc: { version: 1 },
          $set: {
            voided: true,
            syncSeq: seq++,
            updatedAt: ctx.opCreatedAt,
          },
        },
        { returnDocument: "after", session: ctx.session },
      );
    if (record) docs.push(wire("rxRecords", record));
  }

  if (stockItems.length > 0) {
    const movement = (
      id: string,
      productId: string,
      qty: number,
      batchId: string | null,
    ): StoredMovement => ({
      _id: id,
      storeId: ctx.storeId,
      productId,
      type: "sale_return",
      qtyDelta: qty,
      note: sale.invoiceNo,
      refType: "sale_void",
      refId: sale._id,
      ...(batchId ? { batchId } : {}),
      createdAt: ctx.opCreatedAt,
      updatedAt: ctx.opCreatedAt,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: 1,
      syncSeq: seq++,
    });
    const movements: StoredMovement[] = stockItems.flatMap(
      ({ item, index, qty }) => {
        if (!item.batches?.length)
          return [
            movement(
              saleRecordIds.voidMovement(sale._id, index),
              item.productId,
              qty,
              null,
            ),
          ];
        // Per stored allocation: `:vm${i}.${k}` (or `:vm${i}` for one).
        const parts = partsOf(item);
        return parts.map((part, k) =>
          movement(
            saleRecordIds.voidAllocMovement(sale._id, index, k, parts.length),
            item.productId,
            part.qty,
            part.batchId,
          ),
        );
      },
    );
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
  }

  if (writer) docs.push(...(await writer.write(() => seq++)));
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
