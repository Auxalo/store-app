import { describe, expect, it } from "vitest";
import { batchKey } from "../batches";
import {
  bannedOverrideActive,
  batchRecalled,
  catalogCounterRule,
  effectiveRx,
  findDuplicateMedicine,
  isRxClass,
  medicineAliases,
  medicineName,
  needsPackSuffix,
  packSuffix,
  pharmacyProductId,
  productIdOfPharmacy,
  RX_CLASSES,
  rebaseAmounts,
  rebaseMovementIds,
  rxOverrideAllowed,
  stricterRx,
  stripBaseOf,
} from "../catalog";
import {
  MED_FORM_ABBRS,
  MED_FORMS,
  medFormById,
  medFormName,
} from "../med-forms";
import { isDefaultUnit } from "../units";

describe("rx classes (only stricter overrides)", () => {
  it("orders the classes and keeps the stricter one", () => {
    expect(RX_CLASSES[0]).toBe("otc");
    expect(stricterRx("otc", "rx")).toBe("rx");
    expect(stricterRx("narcotic", "antibiotic")).toBe("narcotic");
    expect(stricterRx(null, "otc")).toBe("otc");
    expect(stricterRx("rx", undefined)).toBe("rx");
    expect(stricterRx(undefined, undefined)).toBe("unknown");
    expect(isRxClass("antibiotic")).toBe(true);
    expect(isRxClass("vitamin")).toBe(false);
  });

  it("a shop may make a class stricter, never looser", () => {
    expect(rxOverrideAllowed("otc", "rx")).toBe(true);
    expect(rxOverrideAllowed("rx", "rx")).toBe(true);
    expect(rxOverrideAllowed("narcotic", "otc")).toBe(false);
    expect(rxOverrideAllowed("antibiotic", "rx")).toBe(false);
    // Not in the catalog: anything.
    expect(rxOverrideAllowed(null, "otc")).toBe(true);
    // The catalog reclassifies (tramadol): the stricter of the two applies live.
    expect(effectiveRx("psychotropic", "rx")).toBe("psychotropic");
    expect(effectiveRx("otc", "antibiotic")).toBe("antibiotic");
  });
});

describe("catalog status at the counter", () => {
  it("banned blocks unless the owner's override is for the current catalog version", () => {
    const banned = { status: "banned" as const };
    expect(catalogCounterRule(banned)).toBe("banned");
    const ok = { v: 7, reason: "DGDA letter 12/2026" };
    expect(catalogCounterRule(banned, ok, 7)).toBe("ok");
    // The next catalog version: the override lapses.
    expect(catalogCounterRule(banned, ok, 8)).toBe("banned");
    expect(bannedOverrideActive(ok, null)).toBe(false);
    expect(bannedOverrideActive(null, 7)).toBe(false);
  });

  it("recalled with batch keys blocks only those batches; without keys, like a ban", () => {
    const recall = {
      status: "recalled" as const,
      recallBatchKeys: ["BX-2307A"],
    };
    expect(catalogCounterRule(recall)).toBe("recalledBatches");
    expect(batchRecalled(recall, batchKey("bx 2307a"), batchKey)).toBe(true);
    expect(batchRecalled(recall, batchKey("BX2308"), batchKey)).toBe(false);
    expect(batchRecalled(recall, "", batchKey)).toBe(false);
    expect(
      batchRecalled({ status: "active" }, batchKey("BX2307A"), batchKey),
    ).toBe(false);
    expect(catalogCounterRule({ status: "recalled" })).toBe("banned");
  });

  it("suspended and retired: info only; active or unknown: ok", () => {
    expect(catalogCounterRule({ status: "suspended" })).toBe("info");
    expect(catalogCounterRule({ status: "retired" })).toBe("info");
    expect(catalogCounterRule({ status: "active" })).toBe("ok");
    expect(catalogCounterRule(null)).toBe("ok");
  });
});

describe("add to my shop", () => {
  it("names and aliases from the catalog row", () => {
    expect(
      medicineName({ brand: "Napa", strength: "500 mg", formAbbr: "tab" }),
    ).toBe("Napa 500 mg Tab");
    expect(
      medicineName({ brand: "Ace Plus", strength: "", formAbbr: "" }),
    ).toBe("Ace Plus");
    expect(
      medicineAliases({
        generic: "Paracetamol",
        strength: "500 mg",
        company: "Beximco",
      }),
    ).toBe("Paracetamol 500 mg Beximco");
    expect(packSuffix(14)).toBe("(14's)");
  });

  it("the pharmacy record's id is the product's with :ph", () => {
    expect(pharmacyProductId("p1")).toBe("p1:ph");
    expect(productIdOfPharmacy("p1:ph")).toBe("p1");
  });

  it("same catalog item and strip size opens the existing product; another strip size is new", () => {
    const existing = [
      { productId: "seclo10", catalogId: "c1", stripBase: 10 },
      { productId: "old", catalogId: "c2", stripBase: 10, replaced: true },
    ];
    expect(findDuplicateMedicine("c1", 10, existing)).toBe("seclo10");
    expect(findDuplicateMedicine("c1", 14, existing)).toBeNull();
    expect(needsPackSuffix("c1", 14, existing)).toBe(true);
    expect(needsPackSuffix("c1", 10, existing)).toBe(false);
    // A product replaced by a rebase is not a duplicate.
    expect(findDuplicateMedicine("c2", 10, existing)).toBeNull();
    expect(
      stripBaseOf({
        packs: [
          { unit: "strip", base: 14 },
          { unit: "box", base: 140 },
        ],
      }),
    ).toBe(14);
    expect(stripBaseOf({ packs: [] })).toBe(1);
  });
});

describe("rebase", () => {
  it("a strip product becomes tablets: stock × 10, cost ÷ 10", () => {
    expect(rebaseAmounts({ stock: 50_000, purchasePrice: 1_234 }, 10)).toEqual({
      outQty: 50_000,
      inQty: 500_000,
      purchasePrice: 123,
    });
    // Negative stock moves as it is.
    expect(rebaseAmounts({ stock: -2_000, purchasePrice: 0 }, 10)).toEqual({
      outQty: -2_000,
      inQty: -20_000,
      purchasePrice: 0,
    });
    expect(rebaseMovementIds("op1")).toEqual({ out: "op1:out", in: "op1:in" });
  });
});

describe("canonical forms", () => {
  it("about 40 forms with unique ids and built-in base units", () => {
    expect(MED_FORMS.length).toBeGreaterThanOrEqual(38);
    expect(new Set(MED_FORMS.map((f) => f.id)).size).toBe(MED_FORMS.length);
    for (const form of MED_FORMS) {
      expect(isDefaultUnit(form.base)).toBe(true);
      expect(form.nameBn).not.toBe("");
    }
    expect(medFormById("tab")?.splittable).toBe(true);
    expect(medFormById("syrup")?.base).toBe("bottle");
    expect(medFormById("nope")).toBeNull();
    expect(MED_FORM_ABBRS).toEqual(
      expect.arrayContaining([
        "tab",
        "cap",
        "syr",
        "susp",
        "inj",
        "drop",
        "oint",
        "cream",
        "inh",
        "sach",
        "supp",
      ]),
    );
  });
});

describe("a form's name on screen", () => {
  it("is the Bangla name in Bangla, the English one otherwise", () => {
    const fc = medFormById("tab-fc");
    expect(fc && medFormName(fc, "bn")).toBe("ফিল্ম কোটেড ট্যাবলেট");
    expect(fc && medFormName(fc, "en")).toBe("Film Coated Tablet");
    // A form a newer catalog added without a Bangla name.
    expect(medFormName({ name: "Gel", nameBn: "" }, "bn")).toBe("Gel");
  });
});
