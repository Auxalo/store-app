import type { Role } from "@/auth/permissions";
import type { StoreDB } from "@/db/local/db";
import type { Product } from "@/db/local/types";
import {
  BUSINESS_TYPE_SETTING_KEY,
  PHARMACY_GUARDED_KEYS,
  pharmacySettingProblem,
} from "@/lib/business-type";
import { CURRENCY_SETTING_KEY } from "@/lib/currency";
import { derivedSellingPrice, mrpProblem, packProblem } from "@/lib/packs";
import { derivedSearchFields } from "@/lib/search-fields";
import { TAX_SETTING_KEY } from "@/lib/tax";
import type { CommandInput, CommandPayload, CommandType } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
import { drawerSet } from "./drawer";
import { paymentMethodSave } from "./payment-methods";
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
import { claimSku } from "./sku";
import { shopUnitDecimals, unitSave } from "./units";

export interface LocalContext {
  storeId: string;
  actorUserId: string;
  role: Role;
  deviceId: string;
  /** The signing key of the person working (made when they typed their PIN); see src/auth/op-proof.ts. */
  proofKey?: string;
}

/**
 * The pack and MRP rules on a whole product (the schema checks what it can without the shop's units
 * or, for an edit, the rest of the product). Refused as CONFLICT:<validation key>, e.g.
 * "CONFLICT:packWhole": every level must be a unit counted in whole numbers.
 */
async function checkPacks(
  db: StoreDB,
  p: Pick<Product, "unit" | "packs" | "mrp" | "mrpPer">,
) {
  const problem =
    packProblem(p.unit, p.packs, await shopUnitDecimals(db)) ?? mrpProblem(p);
  if (problem) throw new ConflictError(problem);
}

/**
 * The fields a product edit may touch that change its packs or its MRP. An edit that touches none
 * of them (every grocery edit) is saved exactly as before.
 */
const PACK_FIELDS = ["unit", "packs", "mrp", "mrpPer", "sellingPrice"] as const;

/**
 * A product sold in packs counts its stock, its movements and every sale line's factor in its base
 * unit, so that unit cannot change once stock has moved: 30 tablets would silently become 30 strips.
 * (A product without packs may still change its unit, as it always could: its lines have factor 1.)
 */
async function hasMoved(db: StoreDB, product: Product) {
  if (product.stock !== 0) return true;
  return (
    (await db.stockMovements.where("productId").equals(product.id).count()) > 0
  );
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
    if (fields.packs?.length || typeof fields.mrp === "number")
      await checkPacks(db, fields);
    // With a printed MRP the selling price is worked out from it (per base unit), so every list and
    // report that reads the selling price keeps working; the server works it out the same way.
    const derived = derivedSellingPrice(fields);
    const product = {
      ...fields,
      ...(derived !== null ? { sellingPrice: derived } : {}),
      sku: await claimSku(db, ctx.deviceId, fields.sku),
    };
    await db.products.add({
      ...product,
      stock: openingStock,
      storeId: ctx.storeId,
      createdAt: now,
      updatedAt: now,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
      version: 1,
      deletedAt: null,
      ...derivedSearchFields("products", product),
    });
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
    let changes = input.changes;
    if (PACK_FIELDS.some((field) => changes[field] !== undefined)) {
      const merged = { ...doc, ...changes };
      if (
        changes.unit !== undefined &&
        changes.unit !== doc.unit &&
        (!!doc.packs?.length || !!merged.packs?.length) &&
        (await hasMoved(db, doc))
      )
        throw new ConflictError("UNIT_LOCKED");
      if (merged.packs?.length || typeof merged.mrp === "number")
        await checkPacks(db, merged);
      // The selling price follows the MRP (it is in the edit, so the server and the overlays agree).
      const derived = derivedSellingPrice(merged);
      if (
        derived !== null &&
        (derived !== doc.sellingPrice || changes.sellingPrice !== undefined)
      )
        changes = { ...changes, sellingPrice: derived };
    }
    const next = { ...doc, ...changes };
    await db.products.update(input.id, {
      ...changes,
      ...derivedSearchFields("products", next),
      version: doc.version + 1,
      updatedAt: now,
    });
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

  "stock.adjust": async (db, ctx, input, now) => {
    const doc = await db.products.get(input.productId);
    if (!doc || doc.deletedAt) throw new NotFoundError("product");
    if (await db.stockMovements.get(input.movementId))
      throw new AlreadyExistsError("movement");
    await db.products.update(input.productId, {
      stock: doc.stock + input.qtyDelta,
      version: doc.version + 1,
      updatedAt: now,
    });
    await db.stockMovements.add({
      id: input.movementId,
      storeId: ctx.storeId,
      productId: input.productId,
      type: input.type,
      qtyDelta: input.qtyDelta,
      note: input.note,
      createdAt: now,
      createdBy: ctx.actorUserId,
      deviceId: ctx.deviceId,
    });
    return input;
  },

  "customer.create": (db, ctx, input, now) =>
    customerCreate(db, ctx, input, now),
  "customer.update": (db, _ctx, input, now) => customerUpdate(db, input, now),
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
  "return.void": (db, ctx, input, now) => returnVoid(db, ctx, input, now),
  "purchase.void": (db, ctx, input, now) => purchaseVoid(db, ctx, input, now),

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
