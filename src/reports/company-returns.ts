import {
  type CompanyReturnGroup,
  companyReturnCandidates,
  isSettlementDoc,
  type MoneyStuck,
  moneyStuck,
  type ReturnBatchFacts,
  type ReturnProductFacts,
  type ReturnSupplierFacts,
  type StuckReturnFacts,
  type StuckSettlementFacts,
} from "@/lib/company-returns";
import { NO_REORDER_CATALOG, type ReorderCatalog } from "./reorder";

/**
 * Company returns ("কোম্পানি ফেরত", plan §9.3, Phase 4) from plain records: the builder (what may go
 * back, by manufacturer and supplier) and "আটকে থাকা টাকা" (money stuck in returns not settled yet).
 * The device (company-returns-local.ts) and the server read the same records for the same question
 * and hand them to these functions, so both give the same answer. The rules are
 * src/lib/company-returns.ts.
 */

/** What the builder reads of a product. */
export interface ReturnProductRow {
  id: string;
  name: string;
  unit: string;
  packs?: ReturnProductFacts["packs"];
  purchasePrice?: number | null;
  deletedAt?: string | null;
}

/** What the builder reads of a product's pharmacy record. */
export interface ReturnPharmacyRow {
  productId: string;
  catalogId?: string | null;
  companyId?: string | null;
  /** The company's name as the shop typed it (a custom medicine, or overridden). */
  company?: string | null;
  deletedAt?: string | null;
}

export interface ReturnSupplierRow extends ReturnSupplierFacts {
  deletedAt?: string | null;
}

/** The answer of `/api/pharmacy/company-returns` (online mode) and of the device. */
export interface CompanyReturnBuilder {
  /** The shop's day the expiries were judged against. */
  today: string;
  groups: CompanyReturnGroup[];
}

const nameKey = (name: string) =>
  name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

/**
 * What may go back to the companies today, grouped by manufacturer. A medicine's company is the
 * shop's own (its pharmacy record), else its catalog item's. One the shop only typed a name for
 * (no catalog company) is grouped by that name.
 */
export function companyReturnBuilder(input: {
  products: readonly ReturnProductRow[];
  batches: readonly ReturnBatchFacts[];
  pharmacy: readonly ReturnPharmacyRow[];
  suppliers: readonly ReturnSupplierRow[];
  catalog?: ReorderCatalog;
  today: string;
}): CompanyReturnBuilder {
  const catalog = input.catalog ?? NO_REORDER_CATALOG;
  const records = new Map(
    input.pharmacy.filter((r) => !r.deletedAt).map((r) => [r.productId, r]),
  );
  // Medicines of a catalog company together; the others by the company name the shop typed (the
  // rule groups by company id, which those do not have).
  const parts = new Map<string, ReturnProductFacts[]>();
  for (const p of input.products) {
    const ph = records.get(p.id);
    const companyId =
      ph?.companyId?.trim() ||
      (ph?.catalogId ? catalog.item(ph.catalogId)?.companyId : null) ||
      null;
    const companyName =
      ph?.company?.trim() || (companyId ? catalog.companyName(companyId) : "");
    const part = companyId ? "" : nameKey(companyName);
    const list = parts.get(part) ?? [];
    list.push({
      id: p.id,
      name: p.name,
      unit: p.unit,
      packs: p.packs,
      purchasePrice: p.purchasePrice ?? 0,
      companyId,
      companyName,
      deleted: !!p.deletedAt,
    });
    parts.set(part, list);
  }
  const suppliers = input.suppliers.filter((s) => !s.deletedAt);
  const groups: CompanyReturnGroup[] = [];
  for (const [part, products] of parts)
    for (const g of companyReturnCandidates({
      batches: input.batches,
      products,
      suppliers,
      today: input.today,
    }))
      groups.push(part ? { ...g, key: `n:${part}${g.key}` } : g);
  return { today: input.today, groups: groups.sort(byGroup) };
}

/** Groups with a supplier first, then by company, then by supplier (as one call would order them). */
const byGroup = (a: CompanyReturnGroup, b: CompanyReturnGroup) =>
  Number(a.via === "none") - Number(b.via === "none") ||
  Number(!a.companyName) - Number(!b.companyName) ||
  a.companyName.localeCompare(b.companyName, "en") ||
  a.supplierName.localeCompare(b.supplierName, "en") ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * Money stuck: `returns` is any run of `returns` records holding every company return made with
 * settlement "later" and every settlement (other records in it are ignored).
 */
export function moneyStuckReport(input: {
  returns: ReadonlyArray<object>;
  today: string;
  timeZone: string;
}): MoneyStuck {
  const settlements: StuckSettlementFacts[] = [];
  const returns: StuckReturnFacts[] = [];
  for (const r of input.returns)
    if (isSettlementDoc(r)) settlements.push(r);
    else if ((r as StuckReturnFacts).settlement === "later")
      returns.push(r as StuckReturnFacts);
  return moneyStuck({
    returns,
    settlements,
    today: input.today,
    timeZone: input.timeZone,
  });
}
