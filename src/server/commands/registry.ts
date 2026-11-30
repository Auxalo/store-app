import type { CommandType } from "@/commands/definitions";
import { derivedSearchFields } from "@/lib/search-fields";
import { isTimeZone, TIME_ZONE_SETTING_KEY } from "@/lib/time-zone";
import { writeAudit } from "../audit";
import { caches } from "../cache";
import { allocSeq } from "../sync/txn";
import { drawerSet } from "./drawer";
import {
  type MasterConfig,
  masterCreate,
  masterDelete,
  masterUpdate,
} from "./master-data";
import { paymentMethodSave } from "./payment-methods";
import { productConfig, productCreate, stockAdjust } from "./products";
import {
  expenseCreate,
  expenseVoid,
  openingBalanceCreate,
  paymentCreate,
  paymentVoid,
  purchaseCreate,
  purchaseReturnCreate,
  purchaseVoid,
  returnVoid,
  saleReturnCreate,
} from "./purchasing";
import { saleCreate, saleVoid } from "./sales";
import type { ApplyResult, ServerHandler } from "./types";
import { unitSave } from "./units";

const suppliers: MasterConfig = {
  collection: "suppliers",
  criticalFields: [],
  derive: (doc) => derivedSearchFields("suppliers", doc),
};

const customers: MasterConfig = {
  collection: "customers",
  criticalFields: [],
  derive: (doc) => derivedSearchFields("customers", doc),
};

const categories: MasterConfig = {
  collection: "categories",
  criticalFields: [],
};

interface StoredSetting {
  _id: string;
  storeId: string;
  key: string;
  value: unknown;
  version: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  deviceId: string;
  deletedAt: string | null;
  syncSeq: number;
}

/**
 * One handler per command (the key set is checked against COMMANDS by the compiler).
 * Handlers validate before they write so a conflict or rejection never leaves partial changes.
 */
export const serverCommands: { [T in CommandType]: ServerHandler<T> } = {
  "category.create": (ctx, { id, ...fields }) =>
    masterCreate(ctx, categories, id, fields),
  "category.update": (ctx, { id, baseVersion, changes }) =>
    masterUpdate(ctx, categories, id, baseVersion, changes),
  "category.delete": (ctx, { id }) => masterDelete(ctx, categories, id),

  "product.create": (ctx, payload) => productCreate(ctx, payload),
  "product.update": (ctx, { id, baseVersion, changes }) =>
    masterUpdate(
      ctx,
      productConfig,
      id,
      baseVersion,
      changes,
      async (before, applied) => {
        for (const field of ["purchasePrice", "sellingPrice"] as const) {
          if (field in applied && applied[field] !== before[field]) {
            await writeAudit(ctx, {
              action: "product.priceChange",
              entity: "product",
              entityId: id,
              oldValue: { [field]: before[field] },
              newValue: { [field]: applied[field] },
            });
          }
        }
      },
    ),
  "product.delete": (ctx, { id }) => masterDelete(ctx, productConfig, id),
  "stock.adjust": (ctx, payload) => stockAdjust(ctx, payload),

  // balance is maintained by sales and payments ($inc), never set by a person.
  "customer.create": (ctx, { id, ...fields }) =>
    masterCreate(ctx, customers, id, { ...fields, balance: 0 }),
  "customer.update": (ctx, { id, baseVersion, changes }) =>
    masterUpdate(ctx, customers, id, baseVersion, changes),
  "customer.delete": (ctx, { id }) => masterDelete(ctx, customers, id),
  "sale.create": (ctx, payload) => saleCreate(ctx, payload),
  "sale.void": (ctx, payload) => saleVoid(ctx, payload),

  "supplier.create": (ctx, { id, ...fields }) =>
    masterCreate(ctx, suppliers, id, { ...fields, balance: 0 }),
  "supplier.update": (ctx, { id, baseVersion, changes }) =>
    masterUpdate(ctx, suppliers, id, baseVersion, changes),
  "supplier.delete": (ctx, { id }) => masterDelete(ctx, suppliers, id),
  "purchase.create": (ctx, payload) => purchaseCreate(ctx, payload),
  "party.openingBalance": (ctx, payload) => openingBalanceCreate(ctx, payload),
  "payment.collect": (ctx, payload) => paymentCreate(ctx, "customer", payload),
  "payment.pay": (ctx, payload) => paymentCreate(ctx, "supplier", payload),
  "drawer.set": (ctx, payload) => drawerSet(ctx, payload),
  "expense.create": (ctx, payload) => expenseCreate(ctx, payload),
  "expense.void": (ctx, payload) => expenseVoid(ctx, payload),
  "payment.void": (ctx, payload) => paymentVoid(ctx, payload),
  "saleReturn.create": (ctx, payload) => saleReturnCreate(ctx, payload),
  "purchaseReturn.create": (ctx, payload) => purchaseReturnCreate(ctx, payload),
  "return.void": (ctx, payload) => returnVoid(ctx, payload),
  "purchase.void": (ctx, payload) => purchaseVoid(ctx, payload),

  "unit.save": (ctx, payload) => unitSave(ctx, payload),
  "paymentMethod.save": (ctx, payload) => paymentMethodSave(ctx, payload),

  // Settings are tiny key/value records: the most recent action wins.
  "setting.set": async (ctx, { key, value }): Promise<ApplyResult> => {
    const col = ctx.db.collection<StoredSetting>("settings");
    const _id = `${ctx.storeId}:${key}`;
    const existing = await col.findOne({ _id }, { session: ctx.session });
    const wire = (doc: StoredSetting): ApplyResult => ({
      status: "applied",
      docs: [{ collection: "settings", doc: { ...doc, id: key } as never }],
    });
    if (existing && ctx.opCreatedAt < existing.updatedAt) return wire(existing);

    const syncSeq = await allocSeq(ctx.db, ctx.session, ctx.storeId);
    const doc: StoredSetting = {
      _id,
      storeId: ctx.storeId,
      key,
      value,
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? ctx.opCreatedAt,
      updatedAt: ctx.opCreatedAt,
      updatedBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      deletedAt: null,
      syncSeq,
    };
    await col.replaceOne({ _id }, doc, { upsert: true, session: ctx.session });
    // The shop's time zone also lives on the store, where server reports read it.
    if (key === TIME_ZONE_SETTING_KEY && isTimeZone(value)) {
      await ctx.db
        .collection<{ _id: string; timeZone?: string }>("stores")
        .updateOne(
          { _id: ctx.storeId },
          { $set: { timeZone: value } },
          { session: ctx.session },
        );
      caches.timeZones.delete(ctx.storeId);
    }
    return wire(doc);
  },
};
