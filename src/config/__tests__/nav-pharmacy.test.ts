import { describe, expect, it } from "vitest";
import { navItemsFor, navLabel } from "../nav";

describe("the menu of a pharmacy", () => {
  it("calls the products Medicines & products; a grocery keeps every name", () => {
    const label = (businessType?: "retail" | "pharmacy") =>
      navItemsFor("owner", businessType).find((i) => i.key === "products")
        ?.label;
    expect(label("pharmacy")).toBe("productsPharmacy");
    expect(label("retail")).toBe("products");
    expect(label()).toBe("products");
    expect(navLabel("sales", "pharmacy")).toBe("sales");
  });

  it("has the same entries as a grocery (no pharmacy-only screens yet)", () => {
    const keys = (businessType: "retail" | "pharmacy") =>
      navItemsFor("cashier", businessType).map((i) => i.key);
    expect(keys("pharmacy")).toEqual(keys("retail"));
  });
});
