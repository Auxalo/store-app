import type { Role } from "@/auth/permissions";
import type { StoreDB } from "@/db/local/db";
import type { CatalogDB } from "@/features/pharmacy/catalog/db";
import type { CatalogFacts } from "@/features/pharmacy/catalog/facts";
import {
  BUSINESS_TYPE_SETTING_KEY,
  PHARMACY_GUARDED_KEYS,
  pharmacySettingProblem,
} from "@/lib/business-type";
import { CURRENCY_SETTING_KEY } from "@/lib/currency";
import { TAX_SETTING_KEY } from "@/lib/tax";
import type { CommandInput, CommandPayload, CommandType } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
import {
  batchMerge,
  batchTransfer,
  batchUpdate,
  stockAdjust,
  stockOpening,
} from "./batches";
import {
  purchaseReturnSettle,
  purchaseReturnSettleVoid,
} from "./company-returns";
import { drawerSet } from "./drawer";
import {
  keepMedicineBatches,
  medicineCreate,
  medicineQuickAdd,
  medicineUpdate,
  productRebase,
} from "./medicine";
import { paymentMethodSave } from "./payment-methods";
import { addProduct, applyProductChanges } from "./products";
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
  supplierCreate,
  supplierDelete,
  supplierUpdate,
} from "./purchasing";
import {
  customerCreate,
  customerDelete,
  customerUpdate,
  saleCreate,
  saleVoid,
} from "./sales";
import { shortListAdd, shortListClose, shortListUpdate } from "./short-list";
import { stockCount } from "./stock-count";
import { unitSave } from "./units";

export interface LocalContext {
  storeId: string;
  actorUserId: string;
  role: Role;
  deviceId: string;
  /** The signing key of the person working (made when they typed their PIN); see src/auth/op-proof.ts. */
  proofKey?: string;
  /**
   * The catalog facts a pharmacy command needs (rows, version), read before the transaction by
   * src/commands/local/prepare.ts. Absent for every grocery command.
   */
  catalog?: CatalogFacts;
  /** The device's catalog database (tests give their own; default: the device's). */
  catalogDb?: CatalogDB;
}

/**
 * Applies a command's effect to the device database and returns the payload to queue.
 * Runs inside the same transaction as the queue write, so both happen or neither does.
 */
type LocalHandler<T extends CommandType> = (
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<T>,
  now: string,
) => Promise<CommandPayload<T>>;

export const localCommands: { [T in CommandType]: LocalHandler<T> } = {
  "category.create": async (db, ctx, input, now) => {
    if (await db.categories.get(input.id))
      throw new AlreadyExistsError("category");
    await db.categories.add({
      ...input,
      storeId: ctx.storeId,
      createdAt: now,
      updatedAt: now,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: 1,
      deletedAt: null,
    });
    return input;
  },

  "category.update": async (db, _ctx, input, now) => {
    const doc = await db.categories.get(input.id);
    if (!doc || doc.deletedAt) throw new NotFoundError("category");
    await db.categories.update(input.id, {
      ...input.changes,
      version: doc.version + 1,
      updatedAt: now,
    });
    return { ...input, baseVersion: doc.version };
  },

  "category.delete": async (db, _ctx, input, now) => {
    const doc = await db.categories.get(input.id);
    if (!doc || doc.deletedAt) throw new NotFoundError("category");
    await db.categories.update(input.id, {
      deletedAt: now,
      version: doc.version + 1,
      updatedAt: now,
    });
    return { ...input, baseVersion: doc.version };
  },

  "product.create": async (db, ctx, input, now) => {
    if (await db.products.get(input.id))
      throw new AlreadyExistsError("product");
    const { openingStock, openingMovementId, ...fields } = input;
    const product = await addProduct(db, ctx, fields, openingStock, now);
    if (openingStock !== 0) {
      await db.stockMovements.add({
        id: openingMovementId,
        storeId: ctx.storeId,
        productId: product.id,
        type: "opening",
        qtyDelta: openingStock,
        note: "",
        createdAt: now,
        createdBy: ctx.actorUserId,
        deviceId: ctx.deviceId,
      });
    }
    return { ...input, sku: product.sku, sellingPrice: product.sellingPrice };
  },

  "product.update": async (db, _ctx, input, now) => {
    const doc = await db.products.get(input.id);
    if (!doc || doc.deletedAt) throw new NotFoundError("product");
    const changes = await applyProductChanges(
      db,
      doc,
      await keepMedicineBatches(db, input.id, input.changes),
      now,
    );
    return { ...input, changes, baseVersion: doc.version };
  },

  "product.delete": async (db, _ctx, input, now) => {
    const doc = await db.products.get(input.id);
    if (!doc || doc.deletedAt) throw new NotFoundError("product");
    await db.products.update(input.id, {
      deletedAt: now,
      version: doc.version + 1,
      updatedAt: now,
    });
    return { ...input, baseVersion: doc.version };
  },

  "medicine.create": (db, ctx, input, now) =>
    medicineCreate(db, ctx, input, now),
  "medicine.update": (db, ctx, input, now) =>
    medicineUpdate(db, ctx, input, now),
  "medicine.quickAdd": (db, ctx, input, now) =>
    medicineQuickAdd(db, ctx, input, now),
  "product.rebase": (db, ctx, input, now) => productRebase(db, ctx, input, now),

  "stock.adjust": (db, ctx, input, now) => stockAdjust(db, ctx, input, now),
  "stock.opening": (db, ctx, input, now) => stockOpening(db, ctx, input, now),
  "stock.count": (db, ctx, input, now) => stockCount(db, ctx, input, now),
  "batch.update": (db, ctx, input, now) => batchUpdate(db, ctx, input, now),
  "batch.transfer": (db, ctx, input, now) => batchTransfer(db, ctx, input, now),
  "batch.merge": (db, ctx, input, now) => batchMerge(db, ctx, input, now),

  "customer.create": (db, ctx, input, now) =>
    customerCreate(db, ctx, input, now),
  "customer.update": (db, ctx, input, now) =>
    customerUpdate(db, ctx, input, now),
  "customer.delete": (db, _ctx, input, now) => customerDelete(db, input, now),
  "sale.create": (db, ctx, input, now) => saleCreate(db, ctx, input, now),
  "sale.void": (db, ctx, input, now) => saleVoid(db, ctx, input, now),

  "supplier.create": (db, ctx, input, now) =>
    supplierCreate(db, ctx, input, now),
  "supplier.update": (db, _ctx, input, now) => supplierUpdate(db, input, now),
  "supplier.delete": (db, _ctx, input, now) => supplierDelete(db, input, now),
  "purchase.create": (db, ctx, input, now) =>
    purchaseCreate(db, ctx, input, now),
  "party.openingBalance": (db, ctx, input, now) =>
    openingBalanceCreate(db, ctx, input, now),
  "payment.collect": (db, ctx, input, now) =>
    paymentCreate(db, ctx, "customer", input, now),
  "payment.pay": (db, ctx, input, now) =>
    paymentCreate(db, ctx, "supplier", input, now),
  "drawer.set": (db, ctx, input, now) => drawerSet(db, ctx, input, now),
  "expense.create": (db, ctx, input, now) => expenseCreate(db, ctx, input, now),
  "expense.void": (db, _ctx, input, now) => expenseVoid(db, input, now),
  "payment.void": (db, ctx, input, now) => paymentVoid(db, ctx, input, now),
  "saleReturn.create": (db, ctx, input, now) =>
    saleReturnCreate(db, ctx, input, now),
  "purchaseReturn.create": (db, ctx, input, now) =>
    purchaseReturnCreate(db, ctx, input, now),
  "purchaseReturn.settle": (db, ctx, input, now) =>
    purchaseReturnSettle(db, ctx, input, now),
  "purchaseReturn.settleVoid": (db, ctx, input, now) =>
    purchaseReturnSettleVoid(db, ctx, input, now),
  "return.void": (db, ctx, input, now) => returnVoid(db, ctx, input, now),
  "purchase.void": (db, ctx, input, now) => purchaseVoid(db, ctx, input, now),

  "shortList.add": (db, ctx, input, now) => shortListAdd(db, ctx, input, now),
  "shortList.update": (db, ctx, input, now) =>
    shortListUpdate(db, ctx, input, now),
  "shortList.close": (db, ctx, input, now) =>
    shortListClose(db, ctx, input, now),

  "unit.save": (db, ctx, input, now) => unitSave(db, ctx, input, now),
  "paymentMethod.save": (db, ctx, input, now) =>
    paymentMethodSave(db, ctx, input, now),

  "setting.set": async (db, ctx, input, now) => {
    // (The value's shape is checked by the command's schema, see SETTING_SCHEMAS.)
    // MRPs are printed in taka and include VAT: a pharmacy needs both, when it becomes one and for
    // as long as it is one.
    if (PHARMACY_GUARDED_KEYS.includes(input.key)) {
      const saved = async (key: string) => (await db.settings.get(key))?.value;
      const problem = pharmacySettingProblem(input.key, input.value, {
        businessType: await saved(BUSINESS_TYPE_SETTING_KEY),
        currency: await saved(CURRENCY_SETTING_KEY),
        tax: await saved(TAX_SETTING_KEY),
      });
      if (problem) throw new ConflictError(problem);
    }
    const existing = await db.settings.get(input.key);
    await db.settings.put({
      id: input.key,
      key: input.key,
      value: input.value,
      storeId: ctx.storeId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      updatedBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: (existing?.version ?? 0) + 1,
      deletedAt: null,
      syncSeq: existing?.syncSeq,
    });
    return { ...input, baseVersion: existing?.version ?? 0 };
  },
};
