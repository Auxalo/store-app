import type { StoreDB } from "@/db/local/db";
import type { CatalogFacts } from "@/features/pharmacy/catalog/facts";
import { pharmacyProductId } from "@/lib/catalog";
import type { CommandInput, CommandType } from "../definitions";
import type { LocalContext } from "./registry";

/**
 * Devices (their shop databases) that have rung up a medicine since the app started. Only their
 * sales read the catalog before the transaction; every other sale reads nothing extra (a grocery
 * shop never does), and the one that turns out to hold a medicine is run again with its facts
 * (NeedsCatalogError, src/commands/local/run.ts).
 */
const sellsMedicines = new WeakSet<StoreDB>();

/**
 * Thrown inside a sale's transaction when it holds a medicine but its catalog facts were not read
 * first. Nothing has been written (the transaction aborts); runCommand reads the facts and runs the
 * sale again. Never reaches the screens.
 */
export class NeedsCatalogError extends Error {
  constructor() {
    super("NEEDS_CATALOG");
    this.name = "NeedsCatalogError";
  }
}

/** This device sells medicines: from now on its sales read their catalog facts up front. */
export function markSellsMedicines(db: StoreDB) {
  sellsMedicines.add(db);
}

/**
 * What a command needs from the medicine catalog, read BEFORE its transaction (src/commands/local/
 * run.ts). The catalog is its own database: waiting on it inside the shop's transaction would let
 * IndexedDB close that transaction. Every grocery command returns at once without reading anything
 * (a sale only looks once this device is known to sell medicines, see NeedsCatalogError).
 */
export async function catalogFactsForCommand(
  db: StoreDB,
  ctx: LocalContext,
  type: CommandType,
  input: unknown,
): Promise<CatalogFacts | undefined> {
  const ids = await catalogIdsOf(db, type, input);
  if (ids === null) return undefined;
  const [{ getCatalogDb }, { catalogFactsFor }] = await Promise.all([
    import("@/features/pharmacy/catalog/db"),
    import("@/features/pharmacy/catalog/facts"),
  ]);
  return catalogFactsFor(ctx.catalogDb ?? getCatalogDb(), ids);
}

/** The catalog ids a command touches; null: it needs nothing from the catalog. */
async function catalogIdsOf(
  db: StoreDB,
  type: CommandType,
  input: unknown,
): Promise<Array<string | null | undefined> | null> {
  switch (type) {
    case "sale.create": {
      if (!sellsMedicines.has(db)) return null;
      const lines = (input as CommandInput<"sale.create">).lines;
      const records = (
        await db.pharmacyProducts.bulkGet([
          ...new Set(lines.map((l) => pharmacyProductId(l.productId))),
        ])
      ).filter((r) => !!r);
      // A sale with no medicine in it (every grocery sale) needs nothing.
      if (records.length === 0) return null;
      return records.map((r) => r.catalogId);
    }
    case "medicine.create":
      return [(input as CommandInput<"medicine.create">).pharmacy.catalogId];
    case "medicine.quickAdd":
      return [(input as CommandInput<"medicine.quickAdd">).catalogId];
    case "medicine.update": {
      const p = input as CommandInput<"medicine.update">;
      const ph = await db.pharmacyProducts.get(pharmacyProductId(p.id));
      return [p.pharmacy?.catalogId, ph?.catalogId];
    }
    case "product.rebase": {
      const p = input as CommandInput<"product.rebase">;
      const ph = await db.pharmacyProducts.get(pharmacyProductId(p.fromId));
      return [p.pharmacy?.catalogId, ph?.catalogId];
    }
    default:
      return null;
  }
}
