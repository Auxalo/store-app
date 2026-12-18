import type { CommandPayload } from "@/commands/definitions";
import { pharmacyProductId } from "@/lib/catalog";
import {
  canMoveShortList,
  SHORT_LIST_DAILY_LIMIT,
  type ShortListStatus,
  shortListAdvanceId,
  shortListRowsClosedBy,
} from "@/lib/short-list";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { allocSeq } from "../sync/txn";
import {
  type MasterConfig,
  masterUpdate,
  type StoredDoc,
  toWire,
} from "./master-data";
import { paymentCreate } from "./purchasing";
import type { ApplyResult, ServerCtx } from "./types";

/**
 * "ঘাটতি খাতা" (the short list, pharmacy, plan §7.6; Phase 3) on the server.
 *
 * - `shortList.add` (sale.create): a row, and when the customer leaves an advance (অগ্রিম), their
 *   deposit: an ordinary customer payment `${id}:adv` (src/server/commands/purchasing.ts
 *   paymentCreate), so it is store credit the counter uses when the item is sold to them. At most
 *   SHORT_LIST_DAILY_LIMIT rows per person in 24 hours (the writes are opened to cashiers, which
 *   widens the `actorIsProven` assumption "a cashier can only sell": see src/server/sync/push.ts).
 *   The shop's first row sets the sticky `hasPharmacyData` flag in the same write, so from then on
 *   its pulls include `shortList` (a grocery pull never asks for it).
 * - `shortList.update` (sale.create): status (open → ordered → done; `ordered → open`), details,
 *   or the sale that used the advance. A move the rules do not allow (the row was closed meanwhile
 *   by a purchase on another phone) is dropped, never refused: the other changes still apply.
 * - `shortList.close` (sale.create): rows done, by hand or by the purchase that brought the items
 *   in. Rows already done stay as they are.
 * - A received purchase closes the open rows of its products itself (closeRowsForPurchase), so a
 *   row added on another phone is closed too.
 *
 * Every id named (product, customer, sale, purchase) must be this shop's: a reference into another
 * shop's records is refused (or, for a purchase or sale that only labels the row, left out).
 */

export const SHORT_LIST_COLLECTION = "shortList" as const;

export interface StoredShortListRow extends StoredDoc {
  productId: string | null;
  catalogId: string | null;
  name: string;
  qtyText: string;
  qtyBase?: number | null;
  customerId: string | null;
  customerPhone: string;
  advance: number;
  advanceSaleId: string | null;
  status: ShortListStatus;
  companyId: string | null;
  note: string;
  closedBy: string | null;
  closedAt: string | null;
}

const rowChange = (doc: StoredDoc): WireChange => ({
  collection: SHORT_LIST_COLLECTION,
  doc: toWire(doc),
});

const rows = (ctx: ServerCtx) =>
  ctx.db.collection<StoredShortListRow>(SHORT_LIST_COLLECTION);

/** Whether `id` is one of this shop's records in `collection` (deleted ones too). */
async function ownRecord(
  ctx: ServerCtx,
  collection: string,
  id: string,
): Promise<boolean> {
  return !!(await ctx.db
    .collection<{ _id: string }>(collection)
    .findOne({ _id: id, storeId: ctx.storeId } as never, {
      session: ctx.session,
      projection: { _id: 1 },
    }));
}

/** Whether `id` is one of this shop's purchases, not cancelled. */
async function livePurchase(ctx: ServerCtx, id: string): Promise<boolean> {
  const purchase = await ctx.db
    .collection<{ _id: string; status?: string; deletedAt?: string | null }>(
      "purchases",
    )
    .findOne({ _id: id, storeId: ctx.storeId } as never, {
      session: ctx.session,
      projection: { status: 1, deletedAt: 1 },
    });
  return !!purchase && purchase.status !== "voided" && !purchase.deletedAt;
}

export async function shortListAdd(
  ctx: ServerCtx,
  p: CommandPayload<"shortList.add">,
): Promise<ApplyResult> {
  const existing = await rows(ctx).findOne(
    { _id: p.id },
    { session: ctx.session },
  );
  if (existing) {
    if (existing.storeId !== ctx.storeId)
      return { status: "rejected", error: "ID_COLLISION" };
    // A retry: the row, and its advance as it stands.
    const docs: WireChange[] = [rowChange(existing)];
    if (existing.advance > 0) {
      const payment = await ctx.db
        .collection<StoredDoc>("payments")
        .findOne(
          { _id: shortListAdvanceId(p.id), storeId: ctx.storeId },
          { session: ctx.session },
        );
      if (payment) docs.push({ collection: "payments", doc: toWire(payment) });
    }
    return { status: "applied", docs };
  }

  // At most SHORT_LIST_DAILY_LIMIT rows per person in 24 hours.
  const since = new Date(
    Date.parse(ctx.opCreatedAt) - 24 * 3_600_000,
  ).toISOString();
  const recent = await rows(ctx).countDocuments(
    {
      storeId: ctx.storeId,
      createdBy: ctx.actorUserId,
      createdAt: { $gte: since },
    },
    { session: ctx.session, limit: SHORT_LIST_DAILY_LIMIT },
  );
  if (recent >= SHORT_LIST_DAILY_LIMIT)
    return { status: "rejected", error: "RATE_LIMITED" };

  // Checked before anything is written (a refused pushed operation still commits).
  if (p.productId && !(await ownRecord(ctx, "products", p.productId)))
    return { status: "rejected", error: "NOT_FOUND" };
  if (p.customerId) {
    const customer = await ctx.db
      .collection<{ _id: string; deletedAt?: string | null }>("customers")
      .findOne(
        { _id: p.customerId, storeId: ctx.storeId },
        { session: ctx.session, projection: { deletedAt: 1 } },
      );
    // The advance goes on the customer's account, which must still be there.
    if (!customer || (p.advance > 0 && customer.deletedAt))
      return { status: "rejected", error: "NOT_FOUND" };
  }

  const syncSeq = await allocSeq(ctx.db, ctx.session, ctx.storeId, 1, [
    "hasPharmacyData",
  ]);
  const doc: StoredShortListRow = {
    _id: p.id,
    storeId: ctx.storeId,
    productId: p.productId,
    catalogId: p.catalogId,
    name: p.name,
    qtyText: p.qtyText,
    ...(p.qtyBase !== undefined ? { qtyBase: p.qtyBase } : {}),
    customerId: p.customerId,
    customerPhone: p.customerPhone,
    advance: p.advance,
    advanceSaleId: null,
    status: "open",
    companyId: p.companyId,
    note: p.note,
    closedBy: null,
    closedAt: null,
    version: 1,
    fieldVersions: {},
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    deletedAt: null,
    syncSeq,
  };
  await rows(ctx).insertOne(doc, { session: ctx.session });
  const docs: WireChange[] = [rowChange(doc)];

  // The advance: the customer's deposit, an ordinary payment on their account.
  if (p.advance > 0 && p.customerId) {
    const payment = await paymentCreate(ctx, "customer", {
      id: shortListAdvanceId(p.id),
      partyId: p.customerId,
      amount: p.advance,
      method: p.paymentMethod,
      note: p.name,
    });
    if (payment.status !== "applied") return payment;
    docs.push(...payment.docs);
  }
  await writeAudit(ctx, {
    action: "shortList.add",
    entity: "shortList",
    entityId: p.id,
    newValue: {
      name: p.name,
      productId: p.productId,
      ...(p.advance > 0
        ? { advance: p.advance, customerId: p.customerId }
        : {}),
    },
  });
  return { status: "applied", docs };
}

export async function shortListUpdate(
  ctx: ServerCtx,
  p: CommandPayload<"shortList.update">,
): Promise<ApplyResult> {
  const config: MasterConfig = {
    collection: SHORT_LIST_COLLECTION,
    criticalFields: [],
    refine: async (_ctx, before, effective) => {
      const row = before as StoredShortListRow;
      const also: Record<string, unknown> = {};
      if ("status" in effective) {
        const to = effective.status as ShortListStatus;
        if (to === row.status || !canMoveShortList(row.status, to))
          delete effective.status;
        else if (to === "done") also.closedAt = ctx.opCreatedAt;
      }
      if ("advanceSaleId" in effective) {
        const saleId = effective.advanceSaleId as string;
        // An advance is used once, by a sale of this shop.
        if (
          row.advanceSaleId ||
          !(row.advance > 0) ||
          !(await ownRecord(ctx, "sales", saleId))
        )
          delete effective.advanceSaleId;
      }
      return { also };
    },
  };
  return masterUpdate(ctx, config, p.id, p.baseVersion, p.changes);
}

/**
 * Sets rows done (status, `closedBy`, `closedAt`) with sequence numbers from `nextSeq`, from rows
 * already read. Returns their new records.
 */
async function closeRows(
  ctx: ServerCtx,
  open: StoredShortListRow[],
  purchaseId: string | null,
  nextSeq: () => number,
): Promise<WireChange[]> {
  if (open.length === 0) return [];
  const updated = open.map((row) => {
    const version = row.version + 1;
    const set = {
      status: "done" as const,
      closedBy: purchaseId,
      closedAt: ctx.opCreatedAt,
      "fieldVersions.status": version,
      version,
      syncSeq: nextSeq(),
      updatedAt:
        ctx.opCreatedAt > row.updatedAt ? ctx.opCreatedAt : row.updatedAt,
    };
    return { row, set };
  });
  await rows(ctx).bulkWrite(
    updated.map(({ row, set }) => ({
      updateOne: {
        filter: { _id: row._id, storeId: ctx.storeId },
        update: { $set: set },
      },
    })),
    { session: ctx.session },
  );
  // The new records worked out in memory (no read back).
  return updated.map(({ row, set }) =>
    rowChange({
      ...row,
      status: set.status,
      closedBy: set.closedBy,
      closedAt: set.closedAt,
      fieldVersions: { ...row.fieldVersions, status: set.version },
      version: set.version,
      syncSeq: set.syncSeq,
      updatedAt: set.updatedAt,
    }),
  );
}

export async function shortListClose(
  ctx: ServerCtx,
  p: CommandPayload<"shortList.close">,
): Promise<ApplyResult> {
  const found = await rows(ctx)
    .find(
      { _id: { $in: [...new Set(p.ids)] }, storeId: ctx.storeId },
      { session: ctx.session },
    )
    .toArray();
  // Closed because a purchase brought the items in: only if that purchase is really this shop's
  // and still stands. When it was refused (or discarded, or cancelled) nothing came in, so the rows
  // stay as they are, and sending them back puts them back to open on the device (done is final).
  if (p.purchaseId && !(await livePurchase(ctx, p.purchaseId)))
    return { status: "applied", docs: found.map(rowChange) };
  const open = found.filter((r) => r.status !== "done" && !r.deletedAt);
  const done = found.filter((r) => !open.includes(r));
  const purchaseId = p.purchaseId ?? null;
  let seq =
    open.length > 0
      ? await allocSeq(ctx.db, ctx.session, ctx.storeId, open.length)
      : 0;
  const docs = await closeRows(ctx, open, purchaseId, () => seq++);
  return { status: "applied", docs: [...docs, ...done.map(rowChange)] };
}

/**
 * A received purchase closes the short-list rows still wanted for its products (plan §7.6). Only
 * for a shop with pharmacy data (`hasPharmacyData`, read for free by the purchase's own counter
 * write), so a grocery purchase reads nothing more. One read, and when rows match, one counter
 * write and one bulk write.
 */
export async function closeRowsForPurchase(
  ctx: ServerCtx,
  purchaseId: string,
  productIds: readonly string[],
): Promise<WireChange[]> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return [];
  const wanted = await rows(ctx)
    .find(
      {
        storeId: ctx.storeId,
        status: { $in: ["open", "ordered"] },
        // Rows for these products, and rows of a catalog item only (asked for before the shop
        // stocked it: matched below by the products' catalog items).
        $or: [
          { productId: { $in: ids } },
          { productId: null, catalogId: { $type: "string" } },
        ],
        // Only the rows already there when the purchase was made (as the device closes): a row
        // added after the goods came in (an offline purchase synced late) is still wanted.
        createdAt: { $lte: ctx.opCreatedAt },
        deletedAt: null,
      },
      { session: ctx.session },
    )
    .toArray();
  // A catalog-only row is closed by a purchase of the shop's product for that catalog item (its
  // medicine record says which). Read only when there is such a row.
  const catalogIds = wanted.some((r) => !r.productId && r.catalogId)
    ? await catalogIdsOf(ctx, ids)
    : [];
  // The same rule as the device's (the query above already narrows to it).
  const closing = new Set(
    shortListRowsClosedBy(
      wanted.map((r) => ({
        id: r._id,
        status: r.status,
        productId: r.productId,
        catalogId: r.catalogId,
      })),
      ids,
      catalogIds,
    ).map((r) => r.id),
  );
  const open = wanted.filter((r) => closing.has(r._id));
  if (open.length === 0) return [];
  let seq = await allocSeq(ctx.db, ctx.session, ctx.storeId, open.length);
  return closeRows(ctx, open, purchaseId, () => seq++);
}

/** The catalog items these products of the shop are (from their medicine records). */
async function catalogIdsOf(
  ctx: ServerCtx,
  productIds: readonly string[],
): Promise<string[]> {
  const records = await ctx.db
    .collection<{ _id: string; catalogId?: string | null }>("pharmacyProducts")
    .find(
      {
        _id: { $in: productIds.map(pharmacyProductId) },
        storeId: ctx.storeId,
        deletedAt: null,
      } as never,
      { session: ctx.session, projection: { catalogId: 1 } },
    )
    .toArray();
  return records.flatMap((r) =>
    typeof r.catalogId === "string" ? [r.catalogId] : [],
  );
}
