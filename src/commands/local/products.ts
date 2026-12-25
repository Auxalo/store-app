import type { StoreDB } from "@/db/local/db";
import type { Product } from "@/db/local/types";
import { pharmacyProductId } from "@/lib/catalog";
import { derivedSellingPrice, mrpProblem, packProblem } from "@/lib/packs";
import { derivedSearchFields } from "@/lib/search-fields";
import type { ProductChanges, ProductFields } from "@/schemas/product";
import { ConflictError } from "../errors";
import type { LocalContext } from "./registry";
import { claimSku } from "./sku";
import { shopUnitDecimals } from "./units";

/** Saving and editing a product on the device: shared by the product and medicine commands. */

/**
 * The pack and MRP rules on a whole product (the schema checks what it can without the shop's units
 * or, for an edit, the rest of the product). Refused as CONFLICT:<validation key>, e.g.
 * "CONFLICT:packWhole": every level must be a unit counted in whole numbers.
 */
export async function checkPacks(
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
 * Saves a new product (its packs and MRP checked, its selling price worked out from the MRP, its
 * SKU claimed) with `stock` on hand, and returns the fields as saved. Shared by product.create and
 * the medicine commands.
 */
export async function addProduct<F extends ProductFields & { id: string }>(
  db: StoreDB,
  ctx: LocalContext,
  fields: F,
  stock: number,
  now: string,
): Promise<F> {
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
    stock,
    storeId: ctx.storeId,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
    ...derivedSearchFields("products", product),
  });
  return product;
}

/**
 * Applies an edit to a product (the unit lock, packs and MRP checked, the selling price following
 * the MRP) and returns the changes as saved (they go into the payload, so the server and the
 * overlays apply the same). Shared by product.update and medicine.update.
 */
export async function applyProductChanges(
  db: StoreDB,
  doc: Product,
  input: ProductChanges,
  now: string,
): Promise<ProductChanges> {
  let changes = input;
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
  await db.products.update(doc.id, {
    ...changes,
    ...derivedSearchFields("products", next),
    version: doc.version + 1,
    updatedAt: now,
  });
  return changes;
}

/**
 * A medicine keeps its batches: product.update never turns trackBatch off for a product that has a
 * pharmacy record (its banned / recall rules and register snapshot go by it). The change is dropped,
 * the rest of the edit applies, as on the server (src/server/commands/medicines.ts).
 */
export async function keepMedicineBatches<C extends { trackBatch?: unknown }>(
  db: StoreDB,
  productId: string,
  changes: C,
): Promise<C> {
  if (changes.trackBatch !== false) return changes;
  const ph = await db.pharmacyProducts.get(pharmacyProductId(productId));
  if (!ph || ph.deletedAt) return changes;
  const { trackBatch: _dropped, ...rest } = changes;
  return rest as C;
}
