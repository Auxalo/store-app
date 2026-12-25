import { describe, expect, it } from "vitest";
import {
  appUrlFor,
  brandFor,
  businessTypeForHost,
  DEFAULT_BRAND,
  isPharmacyHost,
  PHARMACY_BRAND,
  PHARMACY_ORIGIN,
  signupBusinessType,
} from "../brand";

describe("the brand of an address", () => {
  it("pharmacy.* is the pharmacy brand, with or without a port", () => {
    for (const host of [
      "pharmacy.hishab.trade",
      "Pharmacy.Hishab.Trade",
      "pharmacy.localhost:3000",
      new URL(PHARMACY_ORIGIN).hostname,
    ])
      expect(brandFor(host)).toBe(PHARMACY_BRAND);
    expect(PHARMACY_BRAND.name).toBe("Trade Hishab Pharmacy");
    expect(PHARMACY_BRAND.nameBn).toBe("ফার্মেসি হিসাব");
  });

  it("everything else keeps the default brand", () => {
    for (const host of [
      "hishab.trade",
      "www.hishab.trade",
      "localhost",
      "pharmacy",
      "mypharmacy.hishab.trade",
      "hishab.trade.pharmacy.evil.com",
      "",
      null,
      undefined,
    ]) {
      expect(isPharmacyHost(host)).toBe(false);
      expect(brandFor(host)).toBe(DEFAULT_BRAND);
    }
  });

  it("sign-up: the chosen kind wins, else the address", () => {
    expect(businessTypeForHost("pharmacy.hishab.trade")).toBe("pharmacy");
    expect(businessTypeForHost("hishab.trade")).toBe("retail");
    expect(signupBusinessType("retail", "pharmacy.hishab.trade")).toBe(
      "retail",
    );
    expect(signupBusinessType(undefined, "pharmacy.hishab.trade:443")).toBe(
      "pharmacy",
    );
    expect(signupBusinessType(undefined, null)).toBe("retail");
  });

  it("mail links: a pharmacy's own address when there is one", () => {
    const env = {
      BETTER_AUTH_URL: "https://hishab.trade/",
      PHARMACY_APP_URL: "https://pharmacy.hishab.trade/",
    };
    expect(appUrlFor("pharmacy", env)).toBe("https://pharmacy.hishab.trade");
    expect(appUrlFor("retail", env)).toBe("https://hishab.trade");
    expect(appUrlFor(undefined, env)).toBe("https://hishab.trade");
    expect(appUrlFor("pharmacy", { ...env, PHARMACY_APP_URL: "" })).toBe(
      "https://hishab.trade",
    );
    expect(appUrlFor("pharmacy", {})).toBe("");
  });
});
