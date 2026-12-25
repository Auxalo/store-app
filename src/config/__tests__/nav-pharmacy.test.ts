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

  it("gives a cashier the same entries as a grocery (the expiry screen needs stock.adjust)", () => {
    const keys = (businessType: "retail" | "pharmacy") =>
      navItemsFor("cashier", businessType).map((i) => i.key);
    expect(keys("pharmacy")).toEqual(keys("retail"));
  });

  it("shows মেয়াদ (expiry) to a pharmacy's manager and owner, never to a grocery", () => {
    const has = (
      role: "owner" | "manager" | "cashier",
      businessType?: "retail" | "pharmacy",
    ) => navItemsFor(role, businessType).some((i) => i.key === "expiry");
    expect(has("owner", "pharmacy")).toBe(true);
    expect(has("manager", "pharmacy")).toBe(true);
    expect(has("cashier", "pharmacy")).toBe(false);
    expect(has("owner", "retail")).toBe(false);
    expect(has("owner")).toBe(false);
  });

  it("shows company returns to those who buy for a pharmacy, never to a grocery", () => {
    const has = (
      role: "owner" | "manager" | "cashier",
      businessType?: "retail" | "pharmacy",
    ) =>
      navItemsFor(role, businessType).some((i) => i.key === "companyReturns");
    expect(has("owner", "pharmacy")).toBe(true);
    expect(has("manager", "pharmacy")).toBe(true);
    expect(has("cashier", "pharmacy")).toBe(false);
    expect(has("owner", "retail")).toBe(false);
    expect(has("owner")).toBe(false);
  });

  it("shows medicines to check to those who may edit products in a pharmacy, never to a grocery", () => {
    const has = (
      role: "owner" | "manager" | "cashier",
      businessType?: "retail" | "pharmacy",
    ) => navItemsFor(role, businessType).some((i) => i.key === "catalogReview");
    expect(has("owner", "pharmacy")).toBe(true);
    expect(has("manager", "pharmacy")).toBe(true);
    expect(has("cashier", "pharmacy")).toBe(false);
    expect(has("owner", "retail")).toBe(false);
  });
});
