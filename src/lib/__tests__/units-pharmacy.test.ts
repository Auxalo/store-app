import { describe, expect, it } from "vitest";
import {
  DEFAULT_UNITS,
  isDefaultUnit,
  isPharmacyUnit,
  makeUnitHelpers,
  PHARMACY_UNITS,
} from "../units";

const tr = (code: string) => `T:${code}`;

describe("pharmacy units", () => {
  it("a retail shop's pickers leave them out, but old records still name them", () => {
    const u = makeUnitHelpers([], tr);
    expect(u.active.map((x) => x.code)).toEqual(
      DEFAULT_UNITS.map((x) => x.code),
    );
    expect(u.name("strip")).toBe("T:strip");
    expect(u.decimals("tab")).toBe(0);
  });

  it("a pharmacy's pickers offer them after the general ones", () => {
    const u = makeUnitHelpers([], tr, "pharmacy");
    expect(u.active.map((x) => x.code)).toEqual([
      ...DEFAULT_UNITS.map((x) => x.code),
      ...PHARMACY_UNITS.map((x) => x.code),
    ]);
    expect(u.active.find((x) => x.code === "strip")?.pharmacyOnly).toBe(true);
  });

  it("are built in and always whole, whatever an old record says", () => {
    expect(isPharmacyUnit("tab")).toBe(true);
    expect(isPharmacyUnit("pcs")).toBe(false);
    expect(isDefaultUnit("strip")).toBe(true);
    const u = makeUnitHelpers(
      [
        {
          code: "tab",
          value: { name: "", decimals: 2, removed: false },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      tr,
      "pharmacy",
    );
    expect(u.decimals("tab")).toBe(0);
  });
});
