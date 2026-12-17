import { describe, expect, it } from "vitest";
import type { Product } from "@/db/local/types";
import { fitsToolbar } from "../medicine-filters";

/**
 * A medicine filter (company, generic, rack, "not in the list", "to check") keeps to what the
 * products toolbar above it asks for: its search box, category, active and stock filters.
 */
const product = (over: Partial<Product>): Product =>
  ({
    id: "p",
    name: "Napa 500 mg Tab",
    nameBn: "",
    sku: "MED-1",
    barcode: "",
    categoryId: null,
    isActive: true,
    stock: 10_000,
    lowStockThreshold: 0,
    aliases: "Paracetamol 500 mg Beximco",
    ...over,
  }) as Product;

describe("medicine filter results and the toolbar", () => {
  it("keep to the search text (name, aliases, code; Bangla digits too)", () => {
    expect(fitsToolbar(product({}), { q: "" })).toBe(true);
    expect(fitsToolbar(product({}), { q: "napa" })).toBe(true);
    expect(fitsToolbar(product({}), { q: "paracetamol ৫০০" })).toBe(true);
    expect(fitsToolbar(product({}), { q: "med-1" })).toBe(true);
    expect(
      fitsToolbar(product({ name: "Seclo 20 Cap", aliases: "" }), {
        q: "napa",
      }),
    ).toBe(false);
  });

  it("keep to the category, active and stock filters", () => {
    const p = product({ categoryId: "c1", stock: 0 });
    expect(fitsToolbar(p, { q: "", categoryId: "c1" })).toBe(true);
    expect(fitsToolbar(p, { q: "", categoryId: "c2" })).toBe(false);
    expect(fitsToolbar(p, { q: "", categoryId: "none" })).toBe(false);
    expect(fitsToolbar(p, { q: "", active: "inactive" })).toBe(false);
    expect(fitsToolbar(p, { q: "", stock: "out" })).toBe(true);
    expect(fitsToolbar(product({}), { q: "", stock: "out" })).toBe(false);
    expect(fitsToolbar(product({}), { q: "", stock: "low" })).toBe(false);
  });
});
