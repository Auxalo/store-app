import { deviceReorderCatalog } from "@/data/ordering";
import type { StoreDB } from "@/db/local/db";
import { shopTimeZone, shopToday } from "@/db/local/queries/batches";
import type { CatalogDB } from "@/features/pharmacy/catalog/db";
import type { MoneyStuck } from "@/lib/company-returns";
import {
  type CompanyReturnBuilder,
  companyReturnBuilder,
  moneyStuckReport,
} from "./company-returns";

/**
 * Company returns read from this device (offline mode): the same rules as the server
 * (src/reports/company-returns.ts). The manufacturers' names come from the device's catalog.
 */
export async function loadCompanyReturnBuilder(
  db: StoreDB,
  options: { today?: string; catalogDb?: CatalogDB } = {},
): Promise<CompanyReturnBuilder> {
  const [batches, suppliers, today] = await Promise.all([
    db.batches.filter((b) => b.qty !== 0 && b.status !== "merged").toArray(),
    db.suppliers.filter((s) => !s.deletedAt).toArray(),
    options.today ?? shopToday(db),
  ]);
  const productIds = [...new Set(batches.map((b) => b.productId))];
  const [products, pharmacy] = await Promise.all([
    db.products.bulkGet(productIds),
    db.pharmacyProducts.where("productId").anyOf(productIds).toArray(),
  ]);
  const catalog = await deviceReorderCatalog(
    pharmacy.map((p) => p.catalogId),
    pharmacy.map((p) => p.companyId),
    options.catalogDb,
  );
  return companyReturnBuilder({
    products: products.filter((p) => !!p),
    batches,
    pharmacy,
    suppliers,
    catalog,
    today,
  });
}

/** "আটকে থাকা টাকা": the company returns still to be settled, by company and by age. */
export async function loadMoneyStuck(
  db: StoreDB,
  today?: string,
): Promise<MoneyStuck> {
  const [returns, timeZone, day] = await Promise.all([
    db.returns.where("kind").anyOf("purchase", "settlement").toArray(),
    shopTimeZone(db),
    today ?? shopToday(db),
  ]);
  return moneyStuckReport({ returns, today: day, timeZone });
}
