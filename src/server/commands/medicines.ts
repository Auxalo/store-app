import { can } from "@/auth/permissions";
import type { CommandPayload } from "@/commands/definitions";
import { batchIdentity, costAtPrice } from "@/lib/batches";
import {
  type BannedOverride,
  type CatalogCounterRule,
  carriedPharmacyFields,
  catalogCounterRule,
  effectiveRx,
  overridesAfter,
  pharmacyProductId,
  type RxClass,
  rebaseAmounts,
  rebaseMovementIds,
  rxOverrideAllowed,
} from "@/lib/catalog";
import { derivedSellingPrice, mrpOf, stockQty } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import { derivedSearchFields } from "@/lib/search-fields";
import { medicineOpeningMovementId } from "@/schemas/medicine";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import {
  blockedCatalog,
  CATALOG_COL,
  type CatalogItemFacts,
  catalogItemFacts,
  type StoredCatalogItem,
} from "../catalog/store";
import { allocSeq } from "../sync/txn";
import {
  BatchWriter,
  loadBatches,
  movementDoc,
  productMrp,
  storeDay,
  writeProducts,
} from "./batches";
import {
  type MasterConfig,
  masterDelete,
  masterUpdate,
  type StoredDoc,
  toWire,
} from "./master-data";
import {
  mrpFields,
  packsAndMrpProblem,
  productChange,
  productConfig,
  type StoredMovement,
} from "./products";
import type { ApplyResult, ServerCtx } from "./types";

/**
 * Medicines (pharmacy; plan §4.6, §4.7, §5.6, §13.5): a core product and its pharmacy record
 * (`pharmacyProducts/${productId}:ph`) written in ONE operation.
 *
 * - `medicine.create` (product.create): from the catalog or custom, with optional stock on the shelf
 *   (one opening batch, movement `${productId}:m0`, the same path as `stock.opening`).
 * - `medicine.update` (product.edit): product changes and/or pharmacy changes; creates the `:ph`
 *   record when a product is linked to the catalog. The owner's "যাচাই করেছি, বৈধ" on a banned
 *   medicine (`bannedOk`) is settings.manage only, and audited.
 * - `medicine.quickAdd` (sale.create): a cashier adds a catalog medicine at the counter: `review`,
 *   `stockStatus: "uncounted"`, at most 50 a day per person.
 * - `product.rebase` (product.edit): a new product in a new base unit takes the old one's stock ×
 *   factor (`${id}:out` / `${id}:in`), at the old purchase price ÷ factor; the old one gets
 *   `replacedBy` and is hidden. Refused for a product kept in batches.
 *
 * Every medicine is kept in batches (`trackBatch: true`, whatever is sent). The first pharmacy
 * record of a shop sets the sticky `hasPharmacyData` flag in the same write (allocSeq), so from then
 * on its pulls include `pharmacyProducts`, and a grocery pull never asks for them.
 *
 * Rules that depend on what can change after the device acted (the catalog's class) never refuse
 * a pushed operation: a looser class than the catalog's is dropped (the catalog's then applies),
 * and refused only online (prepared), where nothing has happened yet (N10).
 */

export const PHARMACY_COLLECTION = "pharmacyProducts" as const;
/** Quick-adds a person may make in 24 hours (plan §14.13). */
export const QUICK_ADD_PER_DAY = 50;

export interface StoredPharmacy extends StoredDoc {
  productId: string;
  catalogId: string | null;
  overrides: string[];
  rxClass?: RxClass;
  review?: boolean;
  bannedOk?: BannedOverride | null;
  /** Added by `medicine.quickAdd` (for the per-person daily limit). */
  quickAdd?: boolean;
}

const phChange = (doc: StoredPharmacy): WireChange => ({
  collection: PHARMACY_COLLECTION,
  doc: toWire(doc),
});
const movementChange = (m: StoredMovement): WireChange => ({
  collection: "stockMovements",
  doc: toWire(m as unknown as StoredDoc),
});

/** Leaves out what was not given (a stored record holds only fields that say something). */
const defined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** The catalog item (global, read-only), or null. */
async function catalogItem(
  ctx: ServerCtx,
  id: string | null | undefined,
): Promise<StoredCatalogItem | null> {
  if (!id) return null;
  return ctx.db.collection<StoredCatalogItem>(CATALOG_COL.items).findOne(
    { _id: id },
    {
      session: ctx.session,
      projection: {
        rx: 1,
        status: 1,
        genericIds: 1,
        companyId: 1,
        formId: 1,
        coldChain: 1,
        v: 1,
      },
    },
  );
}

/** A shop's class for a catalog medicine: only stricter than the catalog's (else see top). */
function checkRx(
  ctx: ServerCtx,
  item: StoredCatalogItem | null,
  rxClass: RxClass | undefined,
): { rxClass?: RxClass; error?: string } {
  if (!rxClass || !item || rxOverrideAllowed(item.rx, rxClass))
    return { rxClass };
  return ctx.prepared ? { error: "RX_TOO_LOOSE" } : { rxClass: undefined };
}

/** The pharmacy record of a product (this shop's), or null. */
async function pharmacyOf(
  ctx: ServerCtx,
  productId: string,
): Promise<StoredPharmacy | null> {
  return ctx.db
    .collection<StoredPharmacy>(PHARMACY_COLLECTION)
    .findOne(
      { _id: pharmacyProductId(productId), storeId: ctx.storeId },
      { session: ctx.session },
    );
}

/**
 * A medicine keeps its batches: product.update never turns trackBatch off for a product that has a
 * pharmacy record (its banned / recall rules and register snapshot go by it). The change is dropped,
 * the rest of the edit applies. (The device does the same, src/commands/local/medicine.ts.)
 */
export async function keepMedicineBatches<C extends { trackBatch?: unknown }>(
  ctx: ServerCtx,
  productId: string,
  changes: C,
): Promise<C> {
  if (changes.trackBatch !== false) return changes;
  const ph = await pharmacyOf(ctx, productId);
  if (!ph || ph.deletedAt) return changes;
  const { trackBatch: _dropped, ...rest } = changes;
  return rest as C;
}

/**
 * A product is deleted, and its pharmacy record with it: a deleted medicine no longer counts as
 * "already in the shop" (the POS and purchase catalog search, "link my products"), so it can be
 * found and added again. A grocery product has no record: one lookup, nothing written.
 */
export async function productDelete(
  ctx: ServerCtx,
  id: string,
): Promise<ApplyResult> {
  const result = await masterDelete(ctx, productConfig, id);
  if (result.status !== "applied") return result;
  const ph = await pharmacyOf(ctx, id);
  if (!ph || ph.deletedAt) return result;
  const gone = await masterDelete(ctx, pharmacyConfig, ph._id);
  return gone.status === "applied"
    ? { status: "applied", docs: [...result.docs, ...gone.docs] }
    : result;
}

function newPharmacyDoc(
  ctx: ServerCtx,
  productId: string,
  fields: Record<string, unknown>,
  syncSeq: number,
): StoredPharmacy {
  const own = defined({
    catalogId: null,
    overrides: [],
    ...fields,
    productId,
  });
  return {
    ...own,
    _id: pharmacyProductId(productId),
    storeId: ctx.storeId,
    productId,
    catalogId: (own.catalogId as string | null) ?? null,
    overrides: (own.overrides as string[]) ?? [],
    version: 1,
    fieldVersions: Object.fromEntries(Object.keys(own).map((f) => [f, 1])),
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    deletedAt: null,
    syncSeq,
  };
}

/** The owner's banned override as stored: who and when, from the operation. */
const stampedOverride = (
  ctx: ServerCtx,
  o: BannedOverride,
): BannedOverride => ({
  v: o.v,
  reason: o.reason,
  by: ctx.actorUserId,
  at: ctx.opCreatedAt,
});

type Opening = NonNullable<CommandPayload<"medicine.create">["opening"]>;

/**
 * Creates a medicine: the product, its `:ph` record and, with stock on the shelf, the opening
 * batch and movement. Validates everything first, then writes (batches, then the product, then the
 * pharmacy record take the sequence numbers in that order).
 */
async function createMedicine(
  ctx: ServerCtx,
  args: {
    id: string;
    product: Record<string, unknown>;
    pharmacy: Record<string, unknown>;
    opening?: Opening;
    /** quickAdd: stays "uncounted" even with stock on the shelf (a manager checks it). */
    keepUncounted?: boolean;
    audit: string;
  },
): Promise<ApplyResult> {
  const { id } = args;
  const products = ctx.db.collection<StoredDoc>("products");
  const existing = await products.findOne(
    { _id: id },
    { session: ctx.session },
  );
  if (existing) {
    if (existing.storeId !== ctx.storeId)
      return { status: "rejected", error: "ID_COLLISION" };
    const ph = await pharmacyOf(ctx, id);
    return {
      status: "applied",
      docs: [productChange(existing), ...(ph ? [phChange(ph)] : [])],
    };
  }

  const pharmacy = { ...args.pharmacy };
  const item = await catalogItem(ctx, pharmacy.catalogId as string | null);
  if (pharmacy.catalogId && !item)
    return { status: "rejected", error: "CATALOG_NOT_FOUND" };
  const rx = checkRx(ctx, item, pharmacy.rxClass as RxClass | undefined);
  if (rx.error) return { status: "rejected", error: rx.error };
  pharmacy.rxClass = rx.rxClass;
  if (pharmacy.bannedOk)
    pharmacy.bannedOk = can(ctx.role, "settings.manage")
      ? stampedOverride(ctx, pharmacy.bannedOk as BannedOverride)
      : undefined;
  // The catalog's keys when the device did not send them (display text is read live from them).
  if (item) {
    pharmacy.genericIds ??= item.genericIds;
    pharmacy.companyId ??= item.companyId;
    pharmacy.formId ??= item.formId;
    pharmacy.catalogSeenV ??= item.v;
  }

  const fields: Record<string, unknown> = defined({
    ...args.product,
    trackBatch: true,
  });
  delete fields.id;
  const problem = await packsAndMrpProblem(ctx, fields);
  if (problem) return { status: "rejected", error: problem };
  const derived = derivedSellingPrice(mrpFields(fields));
  if (derived !== null) fields.sellingPrice = derived;

  // Stock on the shelf: one opening batch (its id worked out again for this shop).
  let writer: BatchWriter | null = null;
  let movementRow: Omit<Parameters<typeof movementDoc>[1], "syncSeq"> | null =
    null;
  let stock = 0;
  if (args.opening) {
    const o = args.opening;
    const key = batchIdentity({ batchNo: o.batchNo, expiry: o.expiry });
    writer = new BatchWriter(ctx, await loadBatches(ctx, [o.batchId]));
    const anchor =
      mrpOf({ mrp: o.mrp, mrpPer: o.mrpPer }) ?? productMrp(fields);
    const result = writer.upsert(
      {
        productId: id,
        key,
        batchNo: o.batchNo,
        expiry: o.expiry,
        mfgDate: o.mfgDate,
        mrp: anchor?.mrp,
        mrpPer: anchor?.mrpPer,
        boxBase: o.boxBase,
        receivedAt: await storeDay(ctx),
      },
      o.batchId,
    );
    stock = stockQty(o);
    const cost =
      o.unitCost !== undefined && o.unitCost > 0
        ? lineTotal(o.unitCost, o.qty)
        : costAtPrice(Number(fields.purchasePrice ?? 0), stock);
    writer.move(result.id, stock, cost);
    movementRow = {
      id: medicineOpeningMovementId(id),
      productId: id,
      type: "opening",
      qtyDelta: stock,
      note: "",
      refType: "opening",
      refId: id,
      batchId: result.id,
      costDelta: cost,
    };
    // Counted on the shelf: its stock is counted now (as stock.opening does).
    if (!args.keepUncounted && fields.stockStatus === "uncounted")
      fields.stockStatus = "tracked";
  }

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    2 + (movementRow ? 1 : 0) + (writer?.size ?? 0),
    ["hasPharmacyData", ...(writer?.flags ?? [])],
  );
  const next = () => seq++;
  const docs: WireChange[] = [];
  if (movementRow) {
    const m = movementDoc(ctx, { ...movementRow, syncSeq: next() });
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertOne(m, { session: ctx.session });
    docs.push(movementChange(m));
  }
  if (writer) docs.push(...(await writer.write(next)));
  const doc: StoredDoc = {
    ...fields,
    _id: id,
    storeId: ctx.storeId,
    stock,
    version: 1,
    fieldVersions: Object.fromEntries(
      [...Object.keys(fields), "stock"].map((f) => [f, 1]),
    ),
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    deletedAt: null,
    syncSeq: next(),
  };
  Object.assign(doc, derivedSearchFields("products", doc));
  await products.insertOne(doc, { session: ctx.session });
  docs.unshift(productChange(doc));
  const ph = newPharmacyDoc(ctx, id, defined(pharmacy), next());
  await ctx.db
    .collection<StoredPharmacy>(PHARMACY_COLLECTION)
    .insertOne(ph, { session: ctx.session });
  docs.splice(1, 0, phChange(ph));
  // Audited: a cashier's quick-add (a write beyond selling) and an owner's banned override. A
  // manager adding a medicine is an ordinary product create (no audit read on that path).
  if (args.audit === "medicine.quickAdd" || ph.bannedOk)
    await writeAudit(ctx, {
      action: args.audit,
      entity: "product",
      entityId: id,
      newValue: {
        catalogId: ph.catalogId,
        ...(stock ? { stock } : {}),
        ...(ph.bannedOk ? { bannedOk: ph.bannedOk } : {}),
      },
    });
  return { status: "applied", docs };
}

export async function medicineCreate(
  ctx: ServerCtx,
  p: CommandPayload<"medicine.create">,
): Promise<ApplyResult> {
  return createMedicine(ctx, {
    id: p.product.id,
    product: p.product,
    pharmacy: p.pharmacy,
    opening: p.opening,
    audit: "medicine.create",
  });
}

/**
 * A cashier's quick-add: the catalog item, the pack and the MRP read off the box; no cost. At most
 * QUICK_ADD_PER_DAY in 24 hours per person (counted from the shop's own pharmacy records).
 */
export async function medicineQuickAdd(
  ctx: ServerCtx,
  p: CommandPayload<"medicine.quickAdd">,
): Promise<ApplyResult> {
  const already = await ctx.db
    .collection<StoredDoc>("products")
    .findOne({ _id: p.id }, { session: ctx.session, projection: { _id: 1 } });
  if (!already) {
    const since = new Date(
      Date.parse(ctx.opCreatedAt) - 24 * 3_600_000,
    ).toISOString();
    const recent = await ctx.db
      .collection<StoredPharmacy>(PHARMACY_COLLECTION)
      .countDocuments(
        {
          storeId: ctx.storeId,
          quickAdd: true,
          createdBy: ctx.actorUserId,
          createdAt: { $gte: since },
        },
        { session: ctx.session, limit: QUICK_ADD_PER_DAY },
      );
    if (recent >= QUICK_ADD_PER_DAY)
      return { status: "rejected", error: "RATE_LIMITED" };
  }
  return createMedicine(ctx, {
    id: p.id,
    product: {
      name: p.name,
      nameBn: p.nameBn,
      sku: "",
      barcode: "",
      categoryId: null,
      unit: p.unit,
      purchasePrice: 0,
      sellingPrice: 0,
      lowStockThreshold: 0,
      description: "",
      isActive: true,
      taxId: "",
      packs: p.packs,
      mrp: p.mrp,
      mrpPer: p.mrpPer,
      aliases: p.aliases,
      stockStatus: "uncounted",
    },
    pharmacy: {
      catalogId: p.catalogId,
      genericIds: p.genericIds,
      companyId: p.companyId,
      formId: p.formId,
      rxClass: p.rxClass,
      coldChain: p.coldChain,
      review: true,
      overrides: [],
      quickAdd: true,
    },
    opening: p.opening,
    keepUncounted: true,
    audit: "medicine.quickAdd",
  });
}

const pharmacyConfig: MasterConfig = {
  collection: PHARMACY_COLLECTION,
  criticalFields: [],
};

/**
 * Product changes and/or pharmacy changes of a medicine, as one operation. Everything is checked
 * before anything is written. The pharmacy record is created when the product has none (linking a
 * product to the catalog), which also makes it a medicine (kept in batches).
 */
export async function medicineUpdate(
  ctx: ServerCtx,
  p: CommandPayload<"medicine.update">,
): Promise<ApplyResult> {
  const products = ctx.db.collection<StoredDoc>("products");
  const product = await products.findOne(
    { _id: p.id, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!product) return { status: "rejected", error: "NOT_FOUND" };
  if (product.deletedAt)
    return {
      status: "rejected",
      error: "DELETED",
      docs: [productChange(product)],
    };
  const ph = await pharmacyOf(ctx, p.id);

  // The pharmacy changes, checked first. A manager's edit of a quick-added medicine, even of the
  // product alone, is the check it was waiting for (as on the device).
  const changes: Record<string, unknown> | null = p.pharmacy
    ? { ...p.pharmacy }
    : ph?.review
      ? { review: false }
      : null;
  if (changes) {
    // Giving or taking back the owner's "checked, legal" is the owner's alone.
    if (changes.bannedOk !== undefined) {
      if (!can(ctx.role, "settings.manage"))
        return { status: "rejected", error: "FORBIDDEN" };
      if (changes.bannedOk)
        changes.bannedOk = stampedOverride(
          ctx,
          changes.bannedOk as BannedOverride,
        );
    }
    const catalogId =
      "catalogId" in changes
        ? (changes.catalogId as string | null)
        : (ph?.catalogId ?? null);
    const item = await catalogItem(ctx, catalogId);
    if (catalogId && !item)
      return { status: "rejected", error: "CATALOG_NOT_FOUND" };
    if ("rxClass" in changes || "catalogId" in changes) {
      const rx = checkRx(
        ctx,
        item,
        (changes.rxClass as RxClass | undefined) ?? ph?.rxClass,
      );
      if (rx.error) return { status: "rejected", error: rx.error };
      if ("rxClass" in changes) {
        if (rx.rxClass) changes.rxClass = rx.rxClass;
        else delete changes.rxClass;
      }
    }
    // A manager's edit is the check a quick-added medicine was waiting for.
    if (ph?.review && !("review" in changes)) changes.review = false;
    // The fields the shop changed from the catalog's (the device sends the list it worked out).
    const overrides = overridesAfter(changes, ph?.overrides, catalogId);
    if (overrides) changes.overrides = overrides;
    if (item && "catalogId" in changes) {
      changes.genericIds ??= item.genericIds;
      changes.companyId ??= item.companyId;
      changes.formId ??= item.formId;
      changes.catalogSeenV ??= item.v;
    }
  }

  const docs: WireChange[] = [];
  // The product: like product.update (fieldVersions, conflicts on prices, the unit lock); a
  // medicine stays kept in batches.
  const productChanges: Record<string, unknown> | null = p.changes
    ? { ...p.changes }
    : null;
  if (productChanges && "trackBatch" in productChanges)
    productChanges.trackBatch = true;
  const linking = !ph && changes !== null && product.trackBatch !== true;
  if (productChanges || linking) {
    const result = await masterUpdate(
      ctx,
      productConfig,
      p.id,
      productChanges ? p.baseVersion : product.version,
      { ...productChanges, ...(linking ? { trackBatch: true } : {}) },
    );
    if (result.status !== "applied") return result;
    docs.push(...result.docs);
  } else docs.push(productChange(product));

  if (changes) {
    if (!ph) {
      const syncSeq = await allocSeq(ctx.db, ctx.session, ctx.storeId, 1, [
        "hasPharmacyData",
      ]);
      const doc = newPharmacyDoc(ctx, p.id, defined(changes), syncSeq);
      await ctx.db
        .collection<StoredPharmacy>(PHARMACY_COLLECTION)
        .insertOne(doc, { session: ctx.session });
      docs.push(phChange(doc));
    } else {
      const result = await masterUpdate(
        ctx,
        pharmacyConfig,
        ph._id,
        p.phBaseVersion,
        changes,
      );
      if (result.status === "rejected") return result;
      docs.push(...result.docs);
    }
    if (changes.bannedOk || changes.bannedOk === null)
      await writeAudit(ctx, {
        action: "medicine.bannedOk",
        entity: "product",
        entityId: p.id,
        oldValue: ph?.bannedOk ?? null,
        newValue: changes.bannedOk,
      });
  } else if (ph) docs.push(phChange(ph));
  return { status: "applied", docs };
}

/**
 * A product's base unit changes (plan §5.6): a new product takes the old one's stock × factor at
 * the old purchase price ÷ factor; the old one gets `replacedBy`, is hidden, and its SKU and barcode
 * pass to the new one when it carries the same. Old sale lines keep pointing at the old product.
 */
export async function productRebase(
  ctx: ServerCtx,
  p: CommandPayload<"product.rebase">,
): Promise<ApplyResult> {
  const ids = rebaseMovementIds(p.id);
  const movements = ctx.db.collection<StoredMovement>("stockMovements");
  const done = await movements.findOne(
    { _id: ids.out },
    { session: ctx.session },
  );
  if (done) {
    if (done.storeId !== ctx.storeId)
      return { status: "rejected", error: "ID_COLLISION" };
    return { status: "applied", docs: [movementChange(done)] };
  }
  const productsCol = ctx.db.collection<StoredDoc>("products");
  const found = await productsCol
    .find(
      { _id: { $in: [p.fromId, p.newProduct.id] }, storeId: ctx.storeId },
      { session: ctx.session },
    )
    .toArray();
  const old = found.find((d) => d._id === p.fromId);
  if (!old) return { status: "rejected", error: "NOT_FOUND" };
  if (old.deletedAt)
    return { status: "rejected", error: "DELETED", docs: [productChange(old)] };
  if (old.replacedBy)
    return {
      status: "rejected",
      error: "ALREADY_REPLACED",
      docs: [productChange(old)],
    };
  if (found.some((d) => d._id === p.newProduct.id))
    return { status: "rejected", error: "ID_COLLISION" };
  // Another shop's record under the new id: a clash, nothing of theirs is touched.
  if (
    await productsCol.countDocuments({ _id: p.newProduct.id } as never, {
      session: ctx.session,
      limit: 1,
    })
  )
    return { status: "rejected", error: "ID_COLLISION" };
  // Batches carry their own quantities and costs: moving them is not a rebase (refused).
  if (
    await ctx.db
      .collection("batches")
      .countDocuments({ storeId: ctx.storeId, productId: p.fromId } as never, {
        session: ctx.session,
        limit: 1,
      })
  )
    return { status: "rejected", error: "HAS_BATCHES" };

  // The new product keeps the old one's pharmacy record when none is given (the link moves on).
  const oldPh = p.pharmacy ? null : await pharmacyOf(ctx, p.fromId);
  let pharmacy: Record<string, unknown> | null = null;
  const given = p.pharmacy
    ? { ...p.pharmacy }
    : oldPh && !oldPh.deletedAt
      ? carriedPharmacyFields(oldPh as unknown as Record<string, unknown>)
      : null;
  if (given) {
    pharmacy = given;
    const item = await catalogItem(ctx, pharmacy.catalogId as string | null);
    if (pharmacy.catalogId && !item)
      return { status: "rejected", error: "CATALOG_NOT_FOUND" };
    const rx = checkRx(ctx, item, pharmacy.rxClass as RxClass | undefined);
    if (rx.error) return { status: "rejected", error: rx.error };
    pharmacy.rxClass = rx.rxClass;
    pharmacy.bannedOk = undefined;
    if (item) {
      pharmacy.genericIds ??= item.genericIds;
      pharmacy.companyId ??= item.companyId;
      pharmacy.formId ??= item.formId;
      pharmacy.catalogSeenV ??= item.v;
    }
  }

  const amounts = rebaseAmounts(
    {
      stock: Number(old.stock ?? 0),
      purchasePrice: Number(old.purchasePrice ?? 0),
    },
    p.factor,
  );
  const fields: Record<string, unknown> = defined({
    ...p.newProduct,
    purchasePrice: amounts.purchasePrice,
    ...(pharmacy ? { trackBatch: true } : {}),
    // Still uncounted if the old one was (as on the device).
    ...(p.newProduct.stockStatus === undefined && old.stockStatus
      ? { stockStatus: old.stockStatus }
      : {}),
  });
  delete fields.id;
  const problem = await packsAndMrpProblem(ctx, fields);
  if (problem) return { status: "rejected", error: problem };
  const derived = derivedSellingPrice(mrpFields(fields));
  if (derived !== null) fields.sellingPrice = derived;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    4 + (pharmacy ? 1 : 0),
    pharmacy ? ["hasPharmacyData"] : [],
  );
  const next = () => seq++;
  const rows = [
    movementDoc(ctx, {
      id: ids.out,
      productId: p.fromId,
      type: "rebase_out",
      qtyDelta: 0 - amounts.outQty,
      note: "",
      refType: "rebase",
      refId: p.id,
      syncSeq: next(),
    }),
    movementDoc(ctx, {
      id: ids.in,
      productId: p.newProduct.id,
      type: "rebase_in",
      qtyDelta: amounts.inQty,
      note: "",
      refType: "rebase",
      refId: p.id,
      syncSeq: next(),
    }),
  ];
  await movements.insertMany(rows, { session: ctx.session });
  const docs: WireChange[] = rows.map(movementChange);

  // The old product first: its codes are freed before the new one takes them.
  const oldSet: Record<string, unknown> = {
    replacedBy: p.newProduct.id,
    isActive: false,
  };
  for (const code of ["sku", "barcode"] as const)
    if (old[code] && fields[code] === old[code]) oldSet[code] = "";
  docs.push(
    ...(await writeProducts(
      ctx,
      new Map([[old._id, old]]),
      new Map([[old._id, 0 - amounts.outQty]]),
      new Map([[old._id, oldSet]]),
      next,
    )),
  );
  const doc: StoredDoc = {
    ...fields,
    _id: p.newProduct.id,
    storeId: ctx.storeId,
    stock: amounts.inQty,
    version: 1,
    fieldVersions: Object.fromEntries(
      [...Object.keys(fields), "stock"].map((f) => [f, 1]),
    ),
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    deletedAt: null,
    syncSeq: next(),
  };
  Object.assign(doc, derivedSearchFields("products", doc));
  await productsCol.insertOne(doc, { session: ctx.session });
  docs.push(productChange(doc));
  if (pharmacy) {
    const ph = newPharmacyDoc(ctx, doc._id, defined(pharmacy), next());
    await ctx.db
      .collection<StoredPharmacy>(PHARMACY_COLLECTION)
      .insertOne(ph, { session: ctx.session });
    docs.push(phChange(ph));
  }
  await writeAudit(ctx, {
    action: "product.rebase",
    entity: "product",
    entityId: p.fromId,
    oldValue: { stock: old.stock, unit: old.unit },
    newValue: {
      newProductId: doc._id,
      unit: doc.unit,
      factor: p.factor,
      stock: amounts.inQty,
      purchasePrice: amounts.purchasePrice,
    },
  });
  return { status: "applied", docs };
}

// ---------------------------------------------------------------------------------------------
// Banned and recalled medicines at the counter (plan §4.7)

export interface CounterRule {
  rule: CatalogCounterRule;
  catalogId: string;
  /** For "recalledBatches": the recalled batch nos. (compared as batch keys). */
  recallBatchKeys?: string[];
}

/** What the counter reads of a medicine's pharmacy record (rules and the `ph` snapshot). */
export type CounterRecord = Pick<
  StoredPharmacy,
  "productId" | "catalogId" | "bannedOk" | "rxClass"
> & { generic?: string };

/** The shop's pharmacy records of these products (one query), by product id. */
export async function counterRecords(
  ctx: ServerCtx,
  productIds: string[],
): Promise<Map<string, CounterRecord>> {
  const out = new Map<string, CounterRecord>();
  if (productIds.length === 0) return out;
  const docs = await ctx.db
    .collection<StoredPharmacy>(PHARMACY_COLLECTION)
    .find(
      {
        _id: { $in: [...new Set(productIds)].map(pharmacyProductId) },
        storeId: ctx.storeId,
        deletedAt: null,
      },
      {
        session: ctx.session,
        projection: {
          productId: 1,
          catalogId: 1,
          bannedOk: 1,
          rxClass: 1,
          generic: 1,
        },
      },
    )
    .toArray();
  for (const d of docs) out.set(d.productId, d as CounterRecord);
  return out;
}

/**
 * A sale line's register snapshot (plan §4.7, N14), worked out as the device does
 * (src/features/pharmacy/catalog/facts.ts salePhSnapshot): the stricter of the catalog's class and
 * the shop's, and the shop's generic text or the catalog's.
 */
export function counterPhSnapshot(
  record: CounterRecord,
  facts: ReadonlyMap<string, CatalogItemFacts>,
): { rx: string; gen: string } {
  const item = record.catalogId ? facts.get(record.catalogId) : undefined;
  return {
    rx: effectiveRx(item?.rx, record.rxClass),
    gen: (record.generic || item?.genericText || "").slice(0, 300),
  };
}

/**
 * The shop's own snapshots of these products' lines (product id → `ph`): one read of their
 * pharmacy records and one of the catalog facts of the linked ones (remembered between sales).
 * Products without a pharmacy record are not in the map.
 */
export async function counterPhSnapshots(
  ctx: ServerCtx,
  productIds: string[],
  known?: ReadonlyMap<string, CounterRecord>,
): Promise<{
  records: Map<string, CounterRecord>;
  ph: Map<string, { rx: string; gen: string }>;
}> {
  const records = known
    ? new Map(known)
    : await counterRecords(ctx, productIds);
  const facts = await catalogItemFacts(
    ctx.db,
    [...records.values()]
      .map((r) => r.catalogId)
      .filter((id): id is string => !!id),
  );
  const ph = new Map<string, { rx: string; gen: string }>();
  for (const [productId, record] of records)
    ph.set(productId, counterPhSnapshot(record, facts));
  return { records, ph };
}

/**
 * What the catalog says of these products at the counter, for the ones it does not simply allow
 * (banned, recalled). Nothing is read when the catalog bans and recalls nothing (the usual case),
 * and one query on the shop's pharmacy records otherwise (none when the caller has them already).
 * Products not in the map sell as usual.
 */
export async function counterRules(
  ctx: ServerCtx,
  productIds: string[],
  records?: ReadonlyMap<string, CounterRecord>,
): Promise<Map<string, CounterRule>> {
  const out = new Map<string, CounterRule>();
  if (productIds.length === 0) return out;
  const blocked = await blockedCatalog(ctx.db);
  if (blocked.items.size === 0) return out;
  const wanted = new Set(productIds);
  const linked = records
    ? [...records.values()].filter(
        (r) =>
          wanted.has(r.productId) &&
          !!r.catalogId &&
          blocked.items.has(r.catalogId),
      )
    : await ctx.db
        .collection<StoredPharmacy>(PHARMACY_COLLECTION)
        .find(
          {
            storeId: ctx.storeId,
            productId: { $in: [...wanted] },
            catalogId: { $in: [...blocked.items.keys()] },
          },
          {
            session: ctx.session,
            projection: { productId: 1, catalogId: 1, bannedOk: 1 },
          },
        )
        .toArray();
  for (const ph of linked) {
    const item = blocked.items.get(ph.catalogId as string);
    if (!item) continue;
    const rule = catalogCounterRule(item, ph.bannedOk, blocked.version);
    if (rule === "ok" || rule === "info") continue;
    out.set(ph.productId, {
      rule,
      catalogId: ph.catalogId as string,
      ...(item.recallBatchKeys
        ? { recallBatchKeys: item.recallBatchKeys }
        : {}),
    });
  }
  return out;
}
