import { can } from "@/auth/permissions";
import type { StoreDB } from "@/db/local/db";
import { shopToday } from "@/db/local/queries/batches";
import type { PharmacyProduct, Product } from "@/db/local/types";
import { costAtPrice } from "@/lib/batches";
import {
  carriedPharmacyFields,
  findDuplicateMedicine,
  overridesAfter,
  pharmacyProductId,
  type RxClass,
  rebaseAmounts,
  rebaseMovementIds,
  rxOverrideAllowed,
  stripBaseOf,
} from "@/lib/catalog";
import { stockQty } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import {
  type MedicineOpening,
  medicineOpeningMovementId,
  type PharmacyChanges,
  type PharmacyFields,
} from "@/schemas/medicine";
import type { CommandInput, CommandPayload } from "../definitions";
import {
  AlreadyExistsError,
  ConflictError,
  NotFoundError,
  PermissionError,
} from "../errors";
import {
  addMovements,
  checkBatchId,
  ensureBatch,
  moveProductStock,
} from "./batches";
import { addProduct, applyProductChanges } from "./products";
import type { LocalContext } from "./registry";

/**
 * Medicines on the device (plan §4.6, §4.7, §5.6; spec Phase 1C §3): the core product and its
 * pharmacy record (`pharmacyProducts/${productId}:ph`) written together in ONE command, the
 * cashier's quick-add from the counter, and rebasing a product onto a new base unit.
 *
 * The catalog lives in its own database: what these handlers need of it (the catalog row's class)
 * was read before the transaction (`ctx.catalog`, src/commands/local/prepare.ts). Without a
 * downloaded catalog those checks are left to the server, which has the catalog too.
 *
 * Errors (CONFLICT:<code>, the server's codes where it has one): RX_TOO_LOOSE (a class looser than
 * the catalog's), DUPLICATE_MEDICINE (the same catalog medicine and strip size is already a
 * product), RATE_LIMITED (50 quick-adds a day per person), HAS_BATCHES (a product with batches
 * cannot be rebased), ALREADY_REPLACED (already rebased).
 */

/** How many medicines one person may quick-add in a day (the server enforces it too). */
export const QUICK_ADD_PER_DAY = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The class a shop sets must be at least as strict as the catalog's (when the device knows it). */
function checkRx(
  ctx: LocalContext,
  catalogId: string | null | undefined,
  rxClass: RxClass | undefined,
) {
  if (!rxClass || !catalogId) return;
  const item = ctx.catalog?.items.get(catalogId);
  if (item && !rxOverrideAllowed(item.rx, rxClass))
    throw new ConflictError("RX_TOO_LOOSE");
}

/** Only the owner says "checked, legal" on a banned medicine; the record keeps who and when. */
function stampBannedOk<T extends { bannedOk?: PharmacyFields["bannedOk"] }>(
  ctx: LocalContext,
  fields: T,
  now: string,
): T {
  if (fields.bannedOk === undefined) return fields;
  if (!can(ctx.role, "settings.manage"))
    throw new PermissionError("settings.manage");
  return fields.bannedOk
    ? {
        ...fields,
        bannedOk: { ...fields.bannedOk, by: ctx.actorUserId, at: now },
      }
    : fields;
}

/** The same catalog medicine with the same strip size is already a product in the shop. */
async function checkDuplicate(
  db: StoreDB,
  catalogId: string | null | undefined,
  product: { packs?: Array<{ unit: string; base: number }> | null },
) {
  if (!catalogId) return;
  const records = await db.pharmacyProducts
    .where("catalogId")
    .equals(catalogId)
    .toArray();
  if (records.length === 0) return;
  const products = await db.products.bulkGet(records.map((r) => r.productId));
  const existing = products.flatMap((p) =>
    p && !p.deletedAt
      ? [
          {
            productId: p.id,
            catalogId,
            stripBase: stripBaseOf(p),
            replaced: !!p.replacedBy,
          },
        ]
      : [],
  );
  if (findDuplicateMedicine(catalogId, stripBaseOf(product), existing))
    throw new ConflictError("DUPLICATE_MEDICINE");
}

/** A new pharmacy record (with the fields as given; the id is the product's + ":ph"). */
async function addPharmacy(
  db: StoreDB,
  ctx: LocalContext,
  productId: string,
  fields: Partial<PharmacyFields> & { quickAdd?: boolean },
  now: string,
): Promise<PharmacyProduct> {
  const id = pharmacyProductId(productId);
  if (await db.pharmacyProducts.get(id))
    throw new AlreadyExistsError("product");
  const record: PharmacyProduct = {
    catalogId: null,
    ...fields,
    overrides: fields.overrides ?? [],
    id,
    productId,
    storeId: ctx.storeId,
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
  } as PharmacyProduct;
  await db.pharmacyProducts.add(record);
  return record;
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

/**
 * Stock on the shelf when a medicine is added: one opening batch (its id checked against its batch
 * no. and expiry, as on the server) and the movement `${productId}:m0`, at the cost given or the
 * product's purchase price.
 */
async function addOpening(
  db: StoreDB,
  ctx: LocalContext,
  product: Pick<Product, "id" | "purchasePrice">,
  opening: MedicineOpening,
  now: string,
  extra: Partial<Product> = {},
) {
  checkBatchId(ctx.storeId, product.id, opening);
  const movementId = medicineOpeningMovementId(product.id);
  if (await db.stockMovements.get(movementId))
    throw new AlreadyExistsError("opening");
  await ensureBatch(
    db,
    ctx,
    product.id,
    {
      batchId: opening.batchId,
      batchNo: opening.batchNo,
      expiry: opening.expiry,
      mfgDate: opening.mfgDate,
      mrp: opening.mrp,
      mrpPer: opening.mrpPer,
      boxBase: opening.boxBase,
      receivedAt: await shopToday(db),
    },
    now,
  );
  const base = stockQty(opening);
  await addMovements(
    db,
    ctx,
    [
      {
        id: movementId,
        productId: product.id,
        type: "opening",
        qtyDelta: base,
        note: "",
        refType: "opening",
        refId: product.id,
        batchId: opening.batchId,
        costDelta:
          opening.unitCost !== undefined && opening.unitCost > 0
            ? lineTotal(opening.unitCost, opening.qty)
            : costAtPrice(product.purchasePrice, base),
      },
    ],
    now,
  );
  await moveProductStock(db, product.id, base, now, extra);
}

// ---------------------------------------------------------------------------------------------
// medicine.create (product.create)

export async function medicineCreate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"medicine.create">,
  now: string,
): Promise<CommandPayload<"medicine.create">> {
  const id = input.product.id;
  if (await db.products.get(id)) throw new AlreadyExistsError("product");
  const pharmacy = stampBannedOk(ctx, input.pharmacy, now);
  checkRx(ctx, pharmacy.catalogId, pharmacy.rxClass);
  await checkDuplicate(db, pharmacy.catalogId, input.product);
  // A medicine always keeps batches (expiry), whatever was sent.
  const product = await addProduct(
    db,
    ctx,
    { ...input.product, trackBatch: true },
    0,
    now,
  );
  await addPharmacy(db, ctx, id, pharmacy, now);
  // Stock counted on the shelf: its stock is counted now (as stock.opening does).
  if (input.opening)
    await addOpening(
      db,
      ctx,
      product,
      input.opening,
      now,
      product.stockStatus === "uncounted" ? { stockStatus: "tracked" } : {},
    );
  return { ...input, product, pharmacy };
}

// ---------------------------------------------------------------------------------------------
// medicine.update (product.edit)

export async function medicineUpdate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"medicine.update">,
  now: string,
): Promise<CommandPayload<"medicine.update">> {
  const doc = await db.products.get(input.id);
  if (!doc || doc.deletedAt) throw new NotFoundError("product");
  const ph = await db.pharmacyProducts.get(pharmacyProductId(input.id));

  let pharmacy: PharmacyChanges | undefined = input.pharmacy
    ? stampBannedOk(ctx, input.pharmacy, now)
    : undefined;
  if (pharmacy) {
    const catalogId =
      pharmacy.catalogId !== undefined ? pharmacy.catalogId : ph?.catalogId;
    // A new class, or a new catalog medicine under the class the shop set. (Only then, as on the
    // server: a catalog that later became stricter never blocks editing the rack.)
    if (pharmacy.rxClass !== undefined || pharmacy.catalogId !== undefined)
      checkRx(ctx, catalogId, pharmacy.rxClass ?? ph?.rxClass);
    const overrides = overridesAfter(pharmacy, ph?.overrides, catalogId);
    if (overrides) pharmacy = { ...pharmacy, overrides };
  }
  // A manager's edit is the check a quick-added medicine was waiting for.
  if (ph?.review && pharmacy?.review === undefined)
    pharmacy = { ...(pharmacy ?? {}), review: false };

  // A medicine keeps batches: linking a product (or any edit of one) never turns them off.
  let changes = input.changes;
  const medicine = !!ph || !!pharmacy;
  if (medicine && (changes?.trackBatch === false || !doc.trackBatch))
    changes = { ...(changes ?? {}), trackBatch: true };
  if (changes) changes = await applyProductChanges(db, doc, changes, now);

  if (pharmacy) {
    if (ph)
      await db.pharmacyProducts.update(ph.id, {
        ...pharmacy,
        version: ph.version + 1,
        updatedAt: now,
      } as Partial<PharmacyProduct>);
    else await addPharmacy(db, ctx, input.id, pharmacy as PharmacyFields, now);
  }
  return {
    id: input.id,
    ...(changes ? { changes } : {}),
    ...(pharmacy ? { pharmacy } : {}),
    baseVersion: doc.version,
    phBaseVersion: ph?.version ?? 0,
  };
}

// ---------------------------------------------------------------------------------------------
// medicine.quickAdd (sale.create): a cashier adds a catalog medicine from the counter

export async function medicineQuickAdd(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"medicine.quickAdd">,
  now: string,
): Promise<CommandPayload<"medicine.quickAdd">> {
  if (await db.products.get(input.id)) throw new AlreadyExistsError("product");
  checkRx(ctx, input.catalogId, input.rxClass);
  await checkDuplicate(db, input.catalogId, input);
  const since = new Date(Date.parse(now) - DAY_MS).toISOString();
  const today = await db.pharmacyProducts
    .filter(
      (r) =>
        r.quickAdd === true &&
        r.createdBy === ctx.actorUserId &&
        r.createdAt >= since,
    )
    .count();
  if (today >= QUICK_ADD_PER_DAY) throw new ConflictError("RATE_LIMITED");

  // No cost and no category: a manager completes it (review). Its stock is not counted yet.
  const product = await addProduct(
    db,
    ctx,
    {
      id: input.id,
      name: input.name,
      nameBn: input.nameBn,
      sku: "",
      barcode: "",
      categoryId: null,
      unit: input.unit,
      purchasePrice: 0,
      sellingPrice: 0,
      lowStockThreshold: 0,
      description: "",
      isActive: true,
      taxId: "",
      packs: input.packs,
      mrp: input.mrp,
      mrpPer: input.mrpPer,
      aliases: input.aliases,
      trackBatch: true,
      stockStatus: "uncounted",
    },
    0,
    now,
  );
  await addPharmacy(
    db,
    ctx,
    product.id,
    {
      catalogId: input.catalogId,
      ...(input.genericIds ? { genericIds: input.genericIds } : {}),
      ...(input.companyId ? { companyId: input.companyId } : {}),
      ...(input.formId ? { formId: input.formId } : {}),
      ...(input.rxClass ? { rxClass: input.rxClass } : {}),
      ...(input.coldChain !== undefined ? { coldChain: input.coldChain } : {}),
      review: true,
      quickAdd: true,
      overrides: [],
    },
    now,
  );
  // What a cashier counts on the shelf is a start, not a stock count: it stays "uncounted".
  if (input.opening) await addOpening(db, ctx, product, input.opening, now);
  return input;
}

// ---------------------------------------------------------------------------------------------
// product.rebase (product.edit): a product's base unit changes (plan §5.6)

export async function productRebase(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"product.rebase">,
  now: string,
): Promise<CommandPayload<"product.rebase">> {
  const ids = rebaseMovementIds(input.id);
  if (await db.stockMovements.get(ids.out))
    throw new AlreadyExistsError("rebase");
  const old = await db.products.get(input.fromId);
  if (!old || old.deletedAt) throw new NotFoundError("product");
  if (old.replacedBy) throw new ConflictError("ALREADY_REPLACED");
  if (await db.products.get(input.newProduct.id))
    throw new AlreadyExistsError("product");
  // Batches hold stock in the old unit, batch by batch: those are moved by hand first.
  if ((await db.batches.where("productId").equals(old.id).count()) > 0)
    throw new ConflictError("HAS_BATCHES");

  // The new product keeps the old one's pharmacy record when none is given (the link moves on).
  // Never the owner's "checked, legal" on a banned medicine: that is given for one product (the
  // server drops it too).
  const oldPh = await db.pharmacyProducts.get(pharmacyProductId(old.id));
  const given = input.pharmacy
    ? { ...input.pharmacy, bannedOk: undefined }
    : oldPh && !oldPh.deletedAt
      ? (carriedPharmacyFields(
          oldPh as unknown as Record<string, unknown>,
        ) as PharmacyFields)
      : undefined;
  const pharmacy = given
    ? (Object.fromEntries(
        Object.entries(given).filter(([, v]) => v !== undefined),
      ) as PharmacyFields)
    : undefined;
  if (pharmacy) checkRx(ctx, pharmacy.catalogId, pharmacy.rxClass);
  // (The server also blanks the old product's SKU and barcode when the new one takes them; here
  // the old one is inactive, which every lookup skips, and its record comes back from the server.)

  const amounts = rebaseAmounts(old, input.factor);
  const newProduct = await addProduct(
    db,
    ctx,
    {
      ...input.newProduct,
      // Cost per new base unit: the old purchase price ÷ factor.
      purchasePrice: amounts.purchasePrice,
      ...(pharmacy ? { trackBatch: true } : {}),
      ...(input.newProduct.stockStatus === undefined && old.stockStatus
        ? { stockStatus: old.stockStatus }
        : {}),
    },
    0,
    now,
  );
  if (pharmacy) await addPharmacy(db, ctx, newProduct.id, pharmacy, now);

  const common = {
    note: "",
    refType: "rebase",
    refId: input.id,
  };
  // Both movements are written even with nothing in stock (as on the server): `${id}:out` is
  // what tells a repeated rebase it was already done.
  await addMovements(
    db,
    ctx,
    [
      {
        ...common,
        id: ids.out,
        productId: old.id,
        type: "rebase_out",
        qtyDelta: 0 - amounts.outQty,
      },
      {
        ...common,
        id: ids.in,
        productId: newProduct.id,
        type: "rebase_in",
        qtyDelta: amounts.inQty,
      },
    ],
    now,
  );
  await moveProductStock(db, newProduct.id, amounts.inQty, now);
  // The old product keeps its history (old sale lines still point at it), out of sight.
  await moveProductStock(db, old.id, 0 - amounts.outQty, now, {
    replacedBy: newProduct.id,
    isActive: false,
  });
  return {
    ...input,
    newProduct,
    ...(pharmacy ? { pharmacy } : {}),
    qty: amounts.outQty,
  };
}
