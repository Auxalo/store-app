import type { CommandType } from "@/commands/definitions";
import {
  BUSINESS_TYPE_SETTING_KEY,
  isBusinessType,
  PHARMACY_GUARDED_KEYS,
  PHARMACY_PROFILE_SETTING_KEY,
  pharmacySettingProblem,
} from "@/lib/business-type";
import { CURRENCY_SETTING_KEY } from "@/lib/currency";
import { mayEditCustomerDiscount } from "@/lib/discount-cap";
import { derivedSearchFields } from "@/lib/search-fields";
import { TAX_SETTING_KEY } from "@/lib/tax";
import { isTimeZone, TIME_ZONE_SETTING_KEY } from "@/lib/time-zone";
import { SETTING_SCHEMAS } from "@/schemas/setting";
import { writeAudit } from "../audit";
import { caches } from "../cache";
import { mirrorPharmacyGate } from "../pharmacy-gate";
import { allocSeq } from "../sync/txn";
import {
  batchMerge,
  batchTransfer,
  batchUpdate,
  stockOpening,
} from "./batches";
import {
  purchaseReturnSettle,
  purchaseReturnSettleVoid,
} from "./company-returns";
import { drawerSet } from "./drawer";
import {
  type MasterConfig,
  masterCreate,
  masterDelete,
  masterUpdate,
} from "./master-data";
import {
  keepMedicineBatches,
  medicineCreate,
  medicineQuickAdd,
  medicineUpdate,
  productDelete,
  productRebase,
} from "./medicines";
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
import { shortListAdd, shortListClose, shortListUpdate } from "./short-list";
import { stockCount } from "./stock-count";
import type { ApplyResult, ServerCtx, ServerHandler } from "./types";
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
 * Why saving this setting would leave a pharmacy without taka prices or with tax on top of the MRP
 * (becoming a pharmacy, or changing the currency or tax of one), as a rejection code, or null.
 * Read from the shop's own settings: two small reads, only for those three keys.
 */
async function pharmacyProblem(
  ctx: ServerCtx,
  key: string,
  value: unknown,
): Promise<string | null> {
  const settings = ctx.db.collection<StoredSetting>("settings");
  // One after the other: operations of one transaction must not run at the same time.
  const read = async (k: string) =>
    k === key
      ? undefined
      : (
          await settings.findOne(
            { _id: `${ctx.storeId}:${k}`, deletedAt: null },
            { session: ctx.session, projection: { value: 1 } },
          )
        )?.value;
  const problem = pharmacySettingProblem(key, value, {
    businessType: await read(BUSINESS_TYPE_SETTING_KEY),
    currency: await read(CURRENCY_SETTING_KEY),
    tax: await read(TAX_SETTING_KEY),
  });
  return problem === "pharmacyNeedsTaka"
    ? "PHARMACY_NEEDS_TAKA"
    : problem === "pharmacyNeedsInclusiveTax"
      ? "PHARMACY_NEEDS_INCLUSIVE_TAX"
      : null;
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
  "product.update": async (ctx, { id, baseVersion, changes }) =>
    masterUpdate(
      ctx,
      productConfig,
      id,
      baseVersion,
      await keepMedicineBatches(ctx, id, changes),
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
  "product.delete": (ctx, { id }) => productDelete(ctx, id),
  // Medicines (pharmacy): the product and its `:ph` record in one operation (src/server/commands/medicines.ts).
  "medicine.create": (ctx, payload) => medicineCreate(ctx, payload),
  "medicine.update": (ctx, payload) => medicineUpdate(ctx, payload),
  "medicine.quickAdd": (ctx, payload) => medicineQuickAdd(ctx, payload),
  "product.rebase": (ctx, payload) => productRebase(ctx, payload),
  "stock.adjust": (ctx, payload) => stockAdjust(ctx, payload),
  "stock.opening": (ctx, payload) => stockOpening(ctx, payload),
  "stock.count": (ctx, payload) => stockCount(ctx, payload),
  "batch.update": (ctx, payload) => batchUpdate(ctx, payload),
  "batch.transfer": (ctx, payload) => batchTransfer(ctx, payload),
  "batch.merge": (ctx, payload) => batchMerge(ctx, payload),

  // balance is maintained by sales and payments ($inc), never set by a person. A customer's own
  // discount (pharmacy) is policy, set by an owner or manager only (plan §8.4): online someone else
  // is refused; a phone's save keeps everything else (its customer may already be on a sale).
  "customer.create": async (ctx, { id, ...fields }) => {
    if (fields.discountBp !== undefined && !mayEditCustomerDiscount(ctx.role)) {
      if (ctx.prepared && fields.discountBp)
        return { status: "rejected", error: "FORBIDDEN" };
      delete fields.discountBp;
    }
    return masterCreate(ctx, customers, id, { ...fields, balance: 0 });
  },
  "customer.update": async (ctx, { id, baseVersion, changes }) => {
    if ("discountBp" in changes && !mayEditCustomerDiscount(ctx.role)) {
      const { discountBp: _ignored, ...rest } = changes;
      if (ctx.prepared || Object.keys(rest).length === 0)
        return { status: "rejected", error: "FORBIDDEN" };
      return masterUpdate(ctx, customers, id, baseVersion, rest);
    }
    return masterUpdate(ctx, customers, id, baseVersion, changes);
  },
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
  // A company return settled over time (plan §9.3, src/server/commands/company-returns.ts).
  "purchaseReturn.settle": (ctx, payload) => purchaseReturnSettle(ctx, payload),
  "purchaseReturn.settleVoid": (ctx, payload) =>
    purchaseReturnSettleVoid(ctx, payload),
  "return.void": (ctx, payload) => returnVoid(ctx, payload),
  "purchase.void": (ctx, payload) => purchaseVoid(ctx, payload),

  // The short list (pharmacy, src/server/commands/short-list.ts): opened to cashiers, rate-limited.
  "shortList.add": (ctx, payload) => shortListAdd(ctx, payload),
  "shortList.update": (ctx, payload) => shortListUpdate(ctx, payload),
  "shortList.close": (ctx, payload) => shortListClose(ctx, payload),

  "unit.save": (ctx, payload) => unitSave(ctx, payload),
  "paymentMethod.save": (ctx, payload) => paymentMethodSave(ctx, payload),

  // Settings are tiny key/value records: the most recent action wins.
  "setting.set": async (ctx, { key, value }): Promise<ApplyResult> => {
    const col = ctx.db.collection<StoredSetting>("settings");
    const _id = `${ctx.storeId}:${key}`;
    const existing = await col.findOne({ _id }, { session: ctx.session });
    const docsOf = (doc: StoredSetting) => [
      { collection: "settings" as const, doc: { ...doc, id: key } as never },
    ];
    const wire = (doc: StoredSetting): ApplyResult => ({
      status: "applied",
      docs: docsOf(doc),
    });
    // A refusal sends back what the server has, so the device puts its own row back (without a
    // row here, the device removes the value it saved: see applyPushResults in src/sync/engine.ts).
    const refuse = (error: string): ApplyResult => ({
      status: "rejected",
      error,
      docs: existing ? docsOf(existing) : [],
    });
    if (existing && ctx.opCreatedAt < existing.updatedAt) return wire(existing);
    // Some keys have a shape (the command's schema checks it too; this keeps a stored value right
    // whatever path it came by).
    const schema = SETTING_SCHEMAS[key];
    if (schema && !schema.safeParse(value).success)
      return refuse("INVALID_PAYLOAD");
    // A pharmacy prices from printed MRPs, which are in taka and include VAT.
    if (PHARMACY_GUARDED_KEYS.includes(key)) {
      const problem = await pharmacyProblem(ctx, key, value);
      if (problem) return refuse(problem);
    }

    // A pharmacy's licences and pharmacists are pharmacy data: from then on the shop is only
    // served to an app that knows pharmacy records (the sticky flag, set in this same write).
    const syncSeq = await allocSeq(
      ctx.db,
      ctx.session,
      ctx.storeId,
      1,
      key === PHARMACY_PROFILE_SETTING_KEY ? ["hasPharmacyData"] : [],
    );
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
    // So is what kind of shop it is (the operator panel and /api/stores/current read it there).
    if (key === BUSINESS_TYPE_SETTING_KEY && isBusinessType(value)) {
      await ctx.db
        .collection<{ _id: string; businessType?: string }>("stores")
        .updateOne(
          { _id: ctx.storeId },
          { $set: { businessType: value } },
          { session: ctx.session },
        );
      // Whether the pharmacy's gate applies goes with it (the cached shopGate is forgotten).
      caches.gate.delete(ctx.storeId);
    }
    // The pharmacy's policy and licences are mirrored on the store, so a sale is checked against
    // them at no extra read (plan §3.1). Only these two keys pay for it.
    await mirrorPharmacyGate(ctx.db, ctx.session, ctx.storeId, key, value);
    return wire(doc);
  },
};
