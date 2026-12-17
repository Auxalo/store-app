import { describe, expect, it } from "vitest";
import {
  catalogMatchKey,
  catalogTokens,
  catalogWords,
  genericTokens,
  medicineMatchKey,
  normalizeCatalogText,
  planCatalogQuery,
  strengthTokens,
  tokensMatch,
} from "../catalog-tokens";

const napa = catalogTokens({
  brand: "Napa",
  strength: "500 mg",
  generics: ["Paracetamol"],
  formAbbr: "tab",
  formName: "Tablet",
  company: "Beximco",
});
const seclo = catalogTokens({
  brand: "Seclo",
  strength: "20 mg",
  generics: ["Omeprazole"],
  formAbbr: "cap",
  formName: "Delayed Release Capsule",
  company: "Square",
});

/** What the device does: the lead token narrows (the Dexie prefix query), the rest in memory. */
const finds = (tok: string[], query: string) => {
  const plan = planCatalogQuery(query);
  if (!plan) return false;
  return (
    tok.some((t) => t.startsWith(plan.lead)) && tokensMatch(tok, plan.tokens)
  );
};

describe("normalisation", () => {
  it("joins numbers to their units and reads Bangla digits", () => {
    expect(normalizeCatalogText("Napa 500 MG")).toBe("napa 500mg");
    expect(normalizeCatalogText("১২০ mg/৫ ml")).toBe("120mg/5ml");
    expect(normalizeCatalogText("Vitamin D3 20,000 I.U.")).toBe(
      "vitamin d3 20000iu",
    );
    expect(normalizeCatalogText("0.1 % w/v")).toBe("0.1% w/v");
    expect(normalizeCatalogText("500 µg")).toBe("500mcg");
    // A unit-looking start of a word is not a unit.
    expect(normalizeCatalogText("2 lozenges")).toBe("2 lozenges");
  });

  it("words keep decimals and drop single letters and stop words", () => {
    expect(catalogWords("Losartan 12.5 mg + Hydrochlorothiazide")).toEqual([
      "losartan",
      "12.5mg",
      "hydrochlorothiazide",
    ]);
    expect(catalogWords("Vitamin B complex")).toEqual(["vitamin", "complex"]);
    expect(strengthTokens("120 mg/5 ml")).toEqual(["120mg", "120", "5ml", "5"]);
    expect(strengthTokens(null)).toEqual([]);
  });
});

describe("row tokens", () => {
  it("brand, generic, strength (bare and with unit), form and company", () => {
    expect(napa).toEqual(
      expect.arrayContaining([
        "napa",
        "paracetamol",
        "500",
        "500mg",
        "tab",
        "tablet",
        "beximco",
      ]),
    );
    expect([...napa].sort()).toEqual(napa);
    expect(new Set(napa).size).toBe(napa.length);
    expect(genericTokens("Omeprazole 20 mg")).toEqual([
      "20",
      "20mg",
      "omeprazole",
    ]);
    // Bangla brand words are tokens too.
    expect(
      catalogTokens({ brand: "Napa", brandBn: "নাপা", strength: "" }),
    ).toContain("নাপা");
  });
});

describe("queries", () => {
  it("napa 500 and omeprazole 20 cap find the right rows", () => {
    expect(finds(napa, "napa 500")).toBe(true);
    expect(finds(seclo, "napa 500")).toBe(false);
    expect(finds(seclo, "omeprazole 20 cap")).toBe(true);
    expect(finds(napa, "omeprazole 20 cap")).toBe(false);
    expect(finds(napa, "nap")).toBe(true);
    expect(finds(napa, "napa 500 mg")).toBe(true);
    expect(finds(napa, "napa 500mg tab")).toBe(true);
    expect(finds(napa, "paracetamol ৫০০")).toBe(true);
    expect(finds(seclo, "seclo capsule")).toBe(true);
  });

  it("the lead token is the most selective one, even when a number comes first", () => {
    expect(planCatalogQuery("500 napa")).toEqual({
      tokens: ["500", "napa"],
      lead: "napa",
      rest: ["500"],
    });
    expect(planCatalogQuery("20 cap omeprazole")?.lead).toBe("omeprazole");
    expect(planCatalogQuery("500mg 20")?.lead).toBe("500mg");
    expect(planCatalogQuery("৫০০")?.lead).toBe("500");
  });

  it("too short a query is not searched", () => {
    expect(planCatalogQuery("")).toBeNull();
    expect(planCatalogQuery(" n ")).toBeNull();
    expect(planCatalogQuery("na")?.lead).toBe("na");
    expect(planCatalogQuery("৫")).toBeNull();
  });
});

describe("linking shop products", () => {
  it("a shop product's name and the catalog row share a key", () => {
    const key = catalogMatchKey({
      brand: "Napa",
      strength: "500 mg",
      formAbbr: "tab",
    });
    expect(key).toBe("500 napa tab");
    expect(medicineMatchKey("NAPA 500mg Tablet")).toBe(key);
    expect(medicineMatchKey("Napa 500 Tab")).toBe(key);
    expect(medicineMatchKey("Napa Extra 500 Tab")).not.toBe(key);
  });
});
