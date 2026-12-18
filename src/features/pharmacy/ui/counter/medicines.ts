import { getLocalDb, type StoreDB } from "@/db/local/db";
import type { PharmacyProduct, Product } from "@/db/local/types";
import { loadProductsOf } from "@/hooks/use-batches";
import {
  type AlternativeCandidate,
  type AlternativeFacts,
  findAlternatives,
} from "@/lib/alternatives";
import { costFor, defaultLevelFactor, listPriceFor } from "@/lib/packs";
import type { CounterMedicine } from "@/stores/counter-ui";
import { type CatalogDB, getCatalogDb } from "../../catalog/db";
import {
  type CatalogFacts,
  catalogFactsFor,
  salePhSnapshot,
} from "../../catalog/facts";
import { recordsOf } from "../counter-recalls";
import { loadAllPharmacy } from "../medicine-records";

/**
 * What the pharmacy counter reads about medicines: the cart's lines (class, generic, company,
 * course) and a medicine's in-stock alternatives (plan §8.1). From the device or the server, the
 * catalog always from the device.
 */

/** The cart's medicines, by product id (products without a pharmacy record are left out). */
export async function loadCartMedicines(
  productIds: readonly string[],
  mode: "online" | "offline",
  dbs: { db?: StoreDB; catalogDb?: CatalogDB } = {},
): Promise<Map<string, CounterMedicine>> {
  const out = new Map<string, CounterMedicine>();
  if (productIds.length === 0) return out;
  const records = await recordsOf(productIds, mode, dbs.db ?? getLocalDb());
  if (records.length === 0) return out;
  const facts = await catalogFactsFor(
    dbs.catalogDb ?? getCatalogDb(),
    records.map((r) => r.catalogId),
  );
  for (const r of records) out.set(r.productId, medicineOf(r, facts));
  return out;
}

function medicineOf(r: PharmacyProduct, facts: CatalogFacts): CounterMedicine {
  const item = r.catalogId ? facts.items.get(r.catalogId) : undefined;
  return {
    productId: r.productId,
    ph: salePhSnapshot(r, facts),
    ...((r.companyId ?? item?.companyId)
      ? { companyId: r.companyId ?? item?.companyId }
      : {}),
    ...(typeof r.courseQty === "number" && r.courseQty > 0
      ? { courseQty: r.courseQty }
      : {}),
  };
}

/** A medicine's generic, strength and form as alternatives compare them. */
function factsOf(r: PharmacyProduct, facts: CatalogFacts): AlternativeFacts {
  const item = r.catalogId ? facts.items.get(r.catalogId) : undefined;
  return {
    generic: r.generic || item?.genericText || "",
    strength: r.strength || item?.strength || "",
    // The catalog's form id for a catalog medicine, the shop's text for a custom one.
    form: item?.formId || r.formId || r.form || "",
  };
}

export interface Alternative extends AlternativeCandidate {
  product: Product;
  /** The level it is added in (base units in one). */
  factor: number;
}

/**
 * The in-stock alternatives of a medicine: the same generic, strength and form, cheapest first.
 * Each priced at its usual level (the strip, else its unit), with its cost for the margin.
 */
export async function loadAlternatives(
  productId: string,
  mode: "online" | "offline",
): Promise<{ target: AlternativeFacts | null; alternatives: Alternative[] }> {
  const records = (await loadAllPharmacy(mode)).filter((r) => !r.deletedAt);
  const own = records.find((r) => r.productId === productId);
  if (!own) return { target: null, alternatives: [] };
  const facts = await catalogFactsFor(
    getCatalogDb(),
    records.map((r) => r.catalogId),
  );
  const target = factsOf(own, facts);
  const pool = findAlternatives(
    { ...target, productId },
    records.map((r) => ({
      ...factsOf(r, facts),
      productId: r.productId,
      name: "",
      sellable: 1,
      price: 0,
    })),
  );
  if (pool.length === 0) return { target, alternatives: [] };
  const products = await loadProductsOf(
    pool.map((c) => c.productId),
    mode,
  );
  const candidates: Alternative[] = [];
  for (const c of pool) {
    const product = products.get(c.productId);
    if (!product) continue;
    const factor = defaultLevelFactor(product);
    candidates.push({
      ...c,
      product,
      factor,
      name: product.name,
      sellable: product.stock,
      price: listPriceFor(product, factor),
      cost: costFor({ purchasePrice: product.purchasePrice ?? 0 }, factor),
      hidden:
        !!product.deletedAt ||
        product.isActive === false ||
        !!product.replacedBy,
    });
  }
  return {
    target,
    alternatives: findAlternatives({ ...target, productId }, candidates),
  };
}
