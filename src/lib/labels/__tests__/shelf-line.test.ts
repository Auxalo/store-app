import { describe, expect, it } from "vitest";
import type { BatchRow } from "../../batches";
import { createFormat } from "../../format";
import { LABEL_SIZES, layoutLabel } from "../label-layout";
import { shelfLabelFacts, shelfLabelLine } from "../shelf-line";

const measure = (text: string, _bold: boolean, size: number) =>
  text.length * size * 0.55;
const batch = (over: Partial<BatchRow>) =>
  ({
    id: "b",
    productId: "p",
    expiry: "2027-07-31",
    qty: 1000,
    status: "active",
    ...over,
  }) as BatchRow;
const bn = { mrp: "এমআরপি", expiry: "মেয়াদ" };
const today = "2026-12-25";

describe("the shelf label line", () => {
  it("MRP and nearest expiry, in the format's digits", () => {
    const facts = { mrp: 45500, expiry: "2027-07-31" };
    expect(shelfLabelLine(facts, bn, createFormat({ locale: "bn" }))).toBe(
      "এমআরপি ৳৪৫৫ · মেয়াদ ০৭/২৭",
    );
    expect(
      shelfLabelLine(
        facts,
        { mrp: "MRP", expiry: "Exp" },
        createFormat({ locale: "en" }),
      ),
    ).toBe("MRP ৳455 · Exp 07/27");
  });

  it("leaves out what is not known", () => {
    const f = createFormat({ locale: "bn" });
    expect(shelfLabelLine({ mrp: 45500, expiry: null }, bn, f)).toBe(
      "এমআরপি ৳৪৫৫",
    );
    expect(shelfLabelLine({ mrp: null, expiry: null }, bn, f)).toBeUndefined();
  });

  it("the nearest expiry that can be sold, of this product", () => {
    const facts = shelfLabelFacts(
      { id: "p", mrp: 45500, mrpPer: 10 },
      [
        batch({ expiry: "2028-01-31" }),
        batch({ expiry: "2027-07-31" }),
        batch({ expiry: "2026-11-30" }),
        batch({ expiry: "2027-02-28", qty: 0 }),
        batch({ expiry: "2027-03-31", status: "quarantined" }),
        batch({ expiry: "2027-01-31", productId: "other" }),
      ],
      today,
    );
    expect(facts).toEqual({ mrp: 45500, expiry: "2027-07-31" });
    expect(
      shelfLabelFacts({ id: "p" }, [batch({ expiry: "9999-12-31" })], today),
    ).toEqual({ mrp: null, expiry: null });
  });
});

describe("the label with the line", () => {
  const input = { name: "Napa 500 mg Tab", barcode: "5901234123457" };
  const detail = "এমআরপি ৳৪৫৫ · মেয়াদ ০৭/২৭";

  it("fits inside every size, under the price", () => {
    for (const size of LABEL_SIZES) {
      const layout = layoutLabel(
        { ...input, price: "৳৪৫", shop: "দোকান", detail },
        size,
        measure,
      );
      if (!layout.ok) throw new Error(layout.problem);
      const last = layout.ops.at(-1);
      if (last?.kind !== "text") throw new Error("no line");
      expect(last.text).toBe(detail);
      expect(last.y + last.size).toBeLessThanOrEqual(layout.height);
      expect(measure(last.text, false, last.size)).toBeLessThanOrEqual(
        layout.width,
      );
      const price = layout.ops.at(-2);
      if (price?.kind !== "text") throw new Error("no price");
      expect(last.y).toBeGreaterThanOrEqual(price.y + price.size);
    }
  });

  it("changes nothing when there is none", () => {
    const size = LABEL_SIZES[0];
    expect(layoutLabel({ ...input, detail: "  " }, size, measure)).toEqual(
      layoutLabel(input, size, measure),
    );
  });
});
