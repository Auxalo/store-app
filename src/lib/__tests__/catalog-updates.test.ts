import { describe, expect, it } from "vitest";
import {
  acceptedBoxBase,
  catalogUpdateOf,
  productPackFacts,
} from "../catalog-updates";

const product = {
  name: "Napa 500 mg Tab",
  packs: [
    { unit: "strip", base: 10 },
    { unit: "box", base: 500 },
  ],
};

describe("catalog update badges", () => {
  it("nothing when the shop already saw this version", () => {
    expect(
      catalogUpdateOf({
        product,
        catalogSeenV: 5,
        item: { v: 5, brand: "Napa New" },
      }),
    ).toBeNull();
  });

  it("nothing when only live fields changed", () => {
    expect(
      catalogUpdateOf({
        product,
        catalogSeenV: 4,
        item: { v: 5, brand: "napa", packs: [{ inner: 10, outer: 50 }] },
      }),
    ).toBeNull();
  });

  it("a new brand name", () => {
    expect(
      catalogUpdateOf({
        product,
        catalogSeenV: 4,
        item: { v: 5, brand: "Napa One" },
      }),
    ).toEqual({ v: 5, brand: { to: "Napa One" } });
  });

  it("a new box count (applies to future purchases)", () => {
    expect(
      catalogUpdateOf({
        product,
        item: { v: 2, brand: "Napa", packs: [{ inner: 10, outer: 51 }] },
      }),
    ).toEqual({ v: 2, box: { from: 50, to: 51 } });
    expect(acceptedBoxBase(10, 51)).toBe(510);
  });

  it("a new strip size: add as a separate product", () => {
    expect(
      catalogUpdateOf({
        product,
        item: { v: 2, brand: "Napa", packs: [{ inner: 14, outer: 50 }] },
      }),
    ).toEqual({ v: 2, stripSize: { from: 10, to: 14 } });
  });

  it("pack facts of a product", () => {
    expect(productPackFacts(product.packs)).toEqual({
      strip: 10,
      boxStrips: 50,
    });
    expect(productPackFacts(undefined)).toEqual({
      strip: null,
      boxStrips: null,
    });
  });
});
