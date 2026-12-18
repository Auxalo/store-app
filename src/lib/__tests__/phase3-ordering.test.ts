import { describe, expect, it } from "vitest";
import {
  batchNoSuggestions,
  editDistance,
  MRP_FIX_SYNC_GRACE_MS,
  MRP_FIX_WINDOW_MS,
  mrpRaiseVerdict,
} from "../batch-checks";
import { enToBn } from "../numerals";
import {
  boxesFor,
  buildTodaysOrder,
  type OrderShortListRow,
  type ReorderCandidate,
  reorderList,
  todaysOrderText,
} from "../reorder";
import {
  canMoveShortList,
  catalogIdsMatching,
  shortListAdvanceFor,
  shortListAdvanceId,
  shortListQtyBase,
  shortListRowsClosedBy,
} from "../short-list";

describe("batch no. did-you-mean (plan §7.4)", () => {
  const batches = [
    { id: "b1", batchKey: "BX2307A" },
    { id: "b2", batchKey: "BX2370A" },
    { id: "b3", batchKey: "ZZ9999" },
    { id: "b4", batchKey: "A12" },
  ];

  it("edit distance counts a swap as one edit", () => {
    expect(editDistance("BX2307A", "BX2307A")).toBe(0);
    expect(editDistance("BX2307A", "BX2370A")).toBe(1);
    expect(editDistance("BX2307", "BX2307A")).toBe(1);
    expect(editDistance("KITTEN", "SITTING")).toBe(3);
    expect(editDistance("ABCDEFG", "XYZ", 2)).toBe(3);
  });

  it("suggests batches within 2 edits of the typed key, nearest first", () => {
    const got = batchNoSuggestions("bx-2307", batches);
    expect(got.map((s) => [s.batch.id, s.distance])).toEqual([
      ["b1", 1],
      ["b2", 2],
    ]);
    // Bangla digits and spacing normalise first.
    expect(
      batchNoSuggestions("BX ২৩০৭B", batches).map((s) => s.batch.id),
    ).toEqual(["b1", "b2"]);
  });

  it("nothing for an exact key, an empty one or a far one; short keys allow one edit", () => {
    expect(batchNoSuggestions("BX-2307A", batches)).toEqual([]);
    expect(batchNoSuggestions("", batches)).toEqual([]);
    expect(batchNoSuggestions("QQQQQQQ", batches)).toEqual([]);
    expect(batchNoSuggestions("A13", batches).map((s) => s.batch.id)).toEqual([
      "b4",
    ]);
    expect(batchNoSuggestions("B13", batches)).toEqual([]);
  });
});

describe("raising a batch's MRP (plan §9.6)", () => {
  const purchaseCreatedAt = "2026-12-18T08:00:00.000Z";
  const at = (ms: number) =>
    new Date(Date.parse(purchaseCreatedAt) + ms).toISOString();

  it("the owner always may", () => {
    expect(
      mrpRaiseVerdict({
        isOwner: true,
        isManager: true,
        purchaseCreatedAt: null,
        now: at(10 * MRP_FIX_WINDOW_MS),
      }),
    ).toBe("ok");
  });

  it("a manager within 24 h of the creating purchase, with a reason", () => {
    const base = { isOwner: false, isManager: true, purchaseCreatedAt };
    expect(
      mrpRaiseVerdict({ ...base, now: at(3600_000), reason: "typo 45→455" }),
    ).toBe("ok");
    expect(
      mrpRaiseVerdict({ ...base, now: at(MRP_FIX_WINDOW_MS), reason: "x" }),
    ).toBe("ok");
    expect(mrpRaiseVerdict({ ...base, now: at(3600_000), reason: "  " })).toBe(
      "reasonRequired",
    );
    expect(
      mrpRaiseVerdict({ ...base, now: at(MRP_FIX_WINDOW_MS + 1), reason: "x" }),
    ).toBe("ownerOnly");
    // A device clock slightly behind the purchase still counts.
    expect(mrpRaiseVerdict({ ...base, now: at(-60_000), reason: "x" })).toBe(
      "ok",
    );
    expect(
      mrpRaiseVerdict({
        ...base,
        purchaseCreatedAt: null,
        now: at(0),
        reason: "x",
      }),
    ).toBe("ownerOnly");
  });

  it("the server's own clock bounds it too: a phone set back in time cannot fix weeks later", () => {
    const base = { isOwner: false, isManager: true, purchaseCreatedAt };
    // The fix is dated 10 h after the purchase by the phone, but reaches the server 47 days later.
    expect(
      mrpRaiseVerdict({
        ...base,
        now: at(10 * 3600_000),
        serverNow: at(47 * MRP_FIX_WINDOW_MS),
        reason: "x",
      }),
    ).toBe("ownerOnly");
    // Made in time and synced a few hours late: still a manager's fix.
    expect(
      mrpRaiseVerdict({
        ...base,
        now: at(20 * 3600_000),
        serverNow: at(MRP_FIX_WINDOW_MS + MRP_FIX_SYNC_GRACE_MS),
        reason: "x",
      }),
    ).toBe("ok");
    expect(
      mrpRaiseVerdict({
        ...base,
        now: at(20 * 3600_000),
        serverNow: at(MRP_FIX_WINDOW_MS + MRP_FIX_SYNC_GRACE_MS + 1),
        reason: "x",
      }),
    ).toBe("ownerOnly");
  });

  it("a cashier never", () => {
    expect(
      mrpRaiseVerdict({
        isOwner: false,
        isManager: false,
        purchaseCreatedAt,
        now: at(1000),
        reason: "x",
      }),
    ).toBe("ownerOnly");
  });
});

describe("short list (plan §7.6)", () => {
  // Napa: tablet, strip of 10, box of 100.
  const napa = [
    { base: 1, names: ["tab", "ট্যাব"] },
    { base: 10, names: ["strip", "পাতা"] },
    { base: 100, names: ["box", "বক্স"] },
  ];

  it("reads the quantity asked for in the product's levels (boxes unless the text names one)", () => {
    expect(shortListQtyBase("২ পাতা", napa)).toBe(20_000);
    expect(shortListQtyBase("2 strips", napa)).toBe(20_000);
    expect(shortListQtyBase("১ বক্স", napa)).toBe(100_000);
    expect(shortListQtyBase("3", napa)).toBe(300_000);
    expect(shortListQtyBase("15 tab", napa)).toBe(15_000);
    expect(shortListQtyBase("কয়েকটা", napa)).toBeNull();
    expect(shortListQtyBase("", napa)).toBeNull();
    expect(shortListQtyBase("0", napa)).toBeNull();
    // Today's order counts it in whole boxes.
    expect(boxesFor(shortListQtyBase("২ পাতা", napa) ?? 0, 100)).toBe(1);
  });

  it("a catalog-only row is matched by the shop's product for that catalog item", () => {
    const rows = [
      { id: "k", status: "open" as const, catalogId: "C" },
      { id: "m", status: "open" as const, productId: "p1", catalogId: "C" },
      { id: "free", status: "open" as const },
    ];
    const productsOf = new Map([["C", ["p7"]]]);
    expect(catalogIdsMatching(rows, ["p7"], productsOf)).toEqual(["C"]);
    expect(catalogIdsMatching(rows, ["p8"], productsOf)).toEqual([]);
    // A row naming a product is matched by that product only.
    expect(shortListRowsClosedBy(rows, ["p7"], ["C"]).map((r) => r.id)).toEqual(
      ["k"],
    );
    expect(shortListRowsClosedBy(rows, ["p1"]).map((r) => r.id)).toEqual(["m"]);
  });

  it("open → ordered → done; done is final", () => {
    expect(canMoveShortList("open", "ordered")).toBe(true);
    expect(canMoveShortList("ordered", "done")).toBe(true);
    expect(canMoveShortList("open", "done")).toBe(true);
    expect(canMoveShortList("ordered", "open")).toBe(true);
    expect(canMoveShortList("done", "open")).toBe(false);
    expect(canMoveShortList("open", "open")).toBe(false);
    expect(shortListAdvanceId("r1")).toBe("r1:adv");
  });

  const rows = [
    {
      id: "r1",
      status: "open" as const,
      productId: "p1",
      customerId: "c1",
      advance: 5000,
    },
    { id: "r2", status: "ordered" as const, productId: "p2" },
    {
      id: "r3",
      status: "done" as const,
      productId: "p1",
      customerId: "c1",
      advance: 2000,
    },
    {
      id: "r4",
      status: "open" as const,
      productId: null,
      catalogId: "cat9",
      customerId: "c1",
      advance: 1000,
    },
    {
      id: "r5",
      status: "open" as const,
      productId: "p1",
      customerId: "c1",
      advance: 700,
      advanceSaleId: "s0",
    },
    {
      id: "r6",
      status: "open" as const,
      productId: "p3",
      customerId: "c2",
      advance: 900,
    },
  ];

  it("a purchase closes the rows still wanted for the products it brought", () => {
    expect(shortListRowsClosedBy(rows, ["p1", "p2"]).map((r) => r.id)).toEqual([
      "r1",
      "r2",
      "r5",
    ]);
  });

  it("an advance is used when the item is sold to that customer, capped by credit and bill", () => {
    const base = {
      rows,
      customerId: "c1",
      productIds: ["p1"],
      total: 100_000,
      availableCredit: 100_000,
    };
    const got = shortListAdvanceFor(base);
    expect(got.creditUsed).toBe(7000);
    expect(got.rows.map((r) => r.id)).toEqual(["r1", "r3"]);
    expect(
      shortListAdvanceFor({ ...base, catalogIds: ["cat9"] }).creditUsed,
    ).toBe(8000);
    expect(
      shortListAdvanceFor({ ...base, availableCredit: 3000 }).creditUsed,
    ).toBe(3000);
    expect(shortListAdvanceFor({ ...base, total: 1500 }).creditUsed).toBe(1500);
    expect(shortListAdvanceFor({ ...base, availableCredit: -500 })).toEqual({
      creditUsed: 0,
      rows: [],
    });
    expect(shortListAdvanceFor({ ...base, customerId: null }).creditUsed).toBe(
      0,
    );
    expect(shortListAdvanceFor({ ...base, customerId: "c2" }).creditUsed).toBe(
      0,
    );
  });
});

describe("reorder list (plan §7.6)", () => {
  const omeprazole = { generic: "Omeprazole", strength: "20 mg", form: "cap" };
  const cand = (
    over: Partial<ReorderCandidate> & { productId: string },
  ): ReorderCandidate => ({
    name: over.productId,
    sellable: 0,
    lowStockThreshold: 0,
    ...over,
  });

  it("boxes are rounded up", () => {
    expect(boxesFor(1, 30)).toBe(1);
    expect(boxesFor(30_000, 30)).toBe(1);
    expect(boxesFor(30_001, 30)).toBe(2);
    expect(boxesFor(0, 30)).toBe(1);
    expect(boxesFor(5000, null)).toBe(5);
  });

  it("one brand in stock covers the generic; otherwise every low brand, by company, in boxes", () => {
    const seclo = cand({
      productId: "seclo",
      name: "Seclo 20",
      ...omeprazole,
      sellable: 10_000,
      lowStockThreshold: 20_000,
      companyId: "sq",
      companyName: "Square",
      boxBase: 140,
    });
    const losectil = cand({
      productId: "losectil",
      name: "Losectil 20",
      ...omeprazole,
      generic: "omeprazole",
      strength: "20mg",
      sellable: 0,
      lowStockThreshold: 30_000,
      companyId: "eskayef",
      companyName: "Eskayef",
      boxBase: 100,
    });
    const omep = cand({
      productId: "omep",
      name: "Omep 20",
      ...omeprazole,
      sellable: 500_000,
      lowStockThreshold: 30_000,
      companyId: "acme",
      companyName: "ACME",
    });
    const napa = cand({
      productId: "napa",
      name: "Napa",
      generic: "Paracetamol",
      strength: "500 mg",
      form: "tab",
      sellable: 40_000,
      lowStockThreshold: 50_000,
      companyId: "bx",
      companyName: "Beximco",
      boxBase: 500,
    });
    const nameless = cand({
      productId: "soap",
      name: "Soap",
      sellable: 1000,
      lowStockThreshold: 2000,
    });
    const quiet = cand({
      productId: "quiet",
      name: "No threshold",
      sellable: 0,
      lowStockThreshold: 0,
    });
    const hidden = cand({
      productId: "gone",
      name: "Gone",
      sellable: 0,
      lowStockThreshold: 10_000,
      hidden: true,
    });

    // Omep is in stock: neither Seclo nor Losectil is flagged.
    expect(
      reorderList([seclo, losectil, omep, napa, nameless, quiet, hidden]).map(
        (l) => l.productId,
      ),
    ).toEqual(["napa", "soap"]);

    const list = reorderList([seclo, losectil, napa, nameless, quiet, hidden]);
    expect(
      list.map((l) => [l.productId, l.companyName, l.boxes, l.alternatives]),
    ).toEqual([
      ["napa", "Beximco", 1, 0],
      ["losectil", "Eskayef", 1, 1],
      ["seclo", "Square", 1, 1],
      ["soap", "", 3, 0],
    ]);
    // 2 × threshold − sellable: Seclo 40000 − 10000 = 30 tablets = 1 box of 140.
    expect(list.find((l) => l.productId === "seclo")?.qtyBase).toBe(30_000);
  });

  it("today's order: short list + reorder by company, with its suppliers, and Bangla WhatsApp text", () => {
    const reorder = reorderList([
      cand({
        productId: "seclo",
        name: "Seclo 20",
        ...omeprazole,
        sellable: 0,
        lowStockThreshold: 140_000,
        companyId: "sq",
        companyName: "Square",
        boxBase: 140,
      }),
      cand({
        productId: "napa",
        name: "Napa",
        generic: "Paracetamol",
        sellable: 0,
        lowStockThreshold: 500_000,
        companyId: "bx",
        companyName: "Beximco",
        boxBase: 500,
      }),
    ]);
    const shortList: OrderShortListRow[] = [
      {
        id: "r1",
        status: "open",
        productId: "seclo",
        name: "Seclo 20",
        qtyBase: 150_000,
        boxBase: 140,
        companyId: "sq",
        companyName: "Square",
      },
      {
        id: "r2",
        status: "open",
        productId: null,
        name: "Maxpro 20",
        qtyText: "২ পাতা",
        companyId: "sq",
        companyName: "Square",
      },
      {
        id: "r3",
        status: "ordered",
        productId: "napa",
        name: "Napa",
        qtyBase: 10_000,
      },
      {
        id: "r4",
        status: "open",
        productId: null,
        name: "Unknown syrup",
        qtyText: "",
      },
    ];
    const groups = buildTodaysOrder({
      reorder,
      shortList,
      suppliers: [
        { id: "s1", name: "Rahim Traders", companyIds: ["sq", "bx"] },
        { id: "s2", name: "Ali Pharma", companyIds: ["sq"] },
      ],
    });
    expect(
      groups.map((g) => [g.companyName, g.suppliers.map((s) => s.id)]),
    ).toEqual([
      ["Beximco", ["s1"]],
      ["Square", ["s2", "s1"]],
      ["", []],
    ]);
    const square = groups[1];
    expect(
      square.lines.map((l) => [l.name, l.boxes, l.qtyText, l.shortListIds]),
    ).toEqual([
      ["Maxpro 20", null, "২ পাতা", ["r2"]],
      // 2 boxes to restock + 2 boxes (150 tablets) for the customer.
      ["Seclo 20", 4, "", ["r1"]],
    ]);
    expect(
      todaysOrderText(groups, {
        date: "2026-12-18",
        shopName: "Shifa Pharmacy",
      }),
    ).toBe(
      [
        "*আজকের অর্ডার* — ১৮/১২/২০২৬",
        "Shifa Pharmacy",
        "",
        "*Beximco*",
        "১. Napa — ২ বক্স",
        "",
        "*Square*",
        "১. Maxpro 20 — ২ পাতা",
        "২. Seclo 20 — ৪ বক্স",
        "",
        "*অন্যান্য*",
        "১. Unknown syrup — পরিমাণ জানাবেন",
        "",
        "মোট ৪টি আইটেম",
      ].join("\n"),
    );
    expect(enToBn("2026-12")).toBe("২০২৬-১২");
  });
});
