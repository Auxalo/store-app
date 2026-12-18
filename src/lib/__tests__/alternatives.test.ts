import { describe, expect, it } from "vitest";
import {
  alternativeKey,
  findAlternatives,
  genericKey,
  LINE_NOTE_MAX,
  strengthKey,
  substituteNote,
} from "../alternatives";

describe("alternatives", () => {
  it("normalises generic, strength and form", () => {
    expect(genericKey("Paracetamol + Caffeine")).toBe("caffeine+paracetamol");
    expect(genericKey("caffeine+PARACETAMOL")).toBe("caffeine+paracetamol");
    expect(strengthKey("500 mg")).toBe("500mg");
    expect(strengthKey("৫০০ mg")).toBe("500mg");
    expect(strengthKey("2.50 mg")).toBe("2.5mg");
    expect(strengthKey("2.00 mg")).toBe("2mg");
    expect(strengthKey("10.05 mg")).toBe("10.05mg");
    expect(strengthKey("120 mg/5 ml")).toBe("120mg/5ml");
    expect(alternativeKey({ generic: "", strength: "500 mg" })).toBeNull();
  });

  it("in-stock products with the same generic, strength and form, cheapest first", () => {
    const target = {
      productId: "napa",
      generic: "Paracetamol",
      strength: "500 mg",
      form: "f_tab",
    };
    const c = (
      productId: string,
      over: Partial<{
        generic: string;
        strength: string;
        form: string;
        sellable: number;
        price: number;
        hidden: boolean;
      }> = {},
    ) => ({
      productId,
      name: productId,
      generic: "paracetamol",
      strength: "500mg",
      form: "f_tab",
      sellable: 1000,
      price: 120,
      ...over,
    });
    const found = findAlternatives(target, [
      c("napa"),
      c("ace", { price: 110 }),
      c("fast", { price: 100 }),
      c("reset", { sellable: 0 }),
      c("old", { hidden: true }),
      c("napa-extra", { generic: "Paracetamol + Caffeine" }),
      c("napa-syrup", { form: "f_syrup" }),
      c("napa-665", { strength: "665 mg" }),
      c("acetram", { price: 110 }),
    ]);
    expect(found.map((f) => f.productId)).toEqual(["fast", "ace", "acetram"]);
    expect(
      findAlternatives({ productId: "x", generic: null }, [c("ace")]),
    ).toEqual([]);
  });

  it("the substitution note fits the line note", () => {
    expect(substituteNote("Napa", "bn")).toBe("Napa-র বদলে");
    expect(substituteNote("Napa", "en")).toBe("instead of Napa");
    const long = substituteNote("X".repeat(100), "bn");
    expect(long.length).toBeLessThanOrEqual(LINE_NOTE_MAX);
    expect(long.endsWith("…-র বদলে")).toBe(true);
    expect(substituteNote("Y".repeat(100), "en").length).toBeLessThanOrEqual(
      LINE_NOTE_MAX,
    );
  });
});
