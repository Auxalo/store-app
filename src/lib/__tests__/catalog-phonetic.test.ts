import { describe, expect, it } from "vitest";
import {
  catalogTokens,
  MAX_ROW_TOKENS,
  phoneticSkeleton,
  planCatalogQueries,
  planCatalogQuery,
  tokensMatch,
  transliterateBangla,
} from "../catalog-tokens";

const row = (
  brand: string,
  strength: string,
  generic: string,
  form: [string, string],
  company: string,
) =>
  catalogTokens({
    brand,
    strength,
    generics: [generic],
    formAbbr: form[0],
    formName: form[1],
    company,
  });
const napa = row("Napa", "500 mg", "Paracetamol", ["tab", "Tablet"], "Beximco");
const seclo = row(
  "Seclo",
  "20 mg",
  "Omeprazole",
  ["cap", "Delayed Release Capsule"],
  "Square",
);
const zimax = row(
  "Zimax",
  "500 mg",
  "Azithromycin",
  ["tab", "Film Coated Tablet"],
  "Square",
);

/** What the device does: the first plan that finds the row, or null. */
const stageOf = (tok: string[], query: string) =>
  planCatalogQueries(query).find(
    (p) => tok.some((t) => t.startsWith(p.lead)) && tokensMatch(tok, p.rest),
  )?.stage ?? null;

describe("phonetic skeletons", () => {
  it("one sound, one skeleton", () => {
    expect(phoneticSkeleton("napa")).toBe("~np");
    for (const w of ["seclo", "seklo", "sekklo", "Seclow", "সেকলো"])
      expect(phoneticSkeleton(w)).toBe("~scl");
    expect(phoneticSkeleton("seftriaxone")).toBe(
      phoneticSkeleton("ceftriaxone"),
    );
    expect(phoneticSkeleton("jimaks")).toBe(phoneticSkeleton("zimax"));
    expect(phoneticSkeleton("fenofibrate")).toBe(
      phoneticSkeleton("phenofibrate"),
    );
    expect(phoneticSkeleton("azitromycin")).toBe(
      phoneticSkeleton("azithromycin"),
    );
    // A vowel at the start stays, but not which one.
    expect(phoneticSkeleton("omeprazole")).toBe("~amprjl");
  });

  it("a brand and the way Bangla shops write it have one skeleton", () => {
    for (const [bangla, brand] of [
      ["এলাট্রল", "Alatrol"],
      ["এ্যালাট্রল", "Alatrol"],
      ["অ্যালাট্রল", "Alatrol"],
      ["এজিথ্রোমাইসিন", "Azithromycin"],
      ["এমোক্সিসিলিন", "Amoxicillin"],
      ["এন্টাসিড", "Antacid"],
      ["এমডোকল", "Amdocal"],
      ["এইস", "Ace"],
      ["ইকোস্প্রিন", "Ecosprin"],
      ["সার্জেল", "Sergel"],
      ["ফ্লাজিল", "Flagyl"],
      ["জেনটামাইসিন", "Gentamicin"],
      ["ভার্জেল", "Vergel"],
      ["serjel", "Sergel"],
    ])
      expect(phoneticSkeleton(bangla), brand).toBe(phoneticSkeleton(brand));
    // A hard g stays one.
    expect(phoneticSkeleton("Losagan")).toBe("~lsgn");
  });

  it("nothing for numbers, other scripts and words that leave too little", () => {
    for (const w of ["", "500mg", "b12", "naa", "ao", "العربية"])
      expect(phoneticSkeleton(w)).toBeNull();
  });
});

describe("Bangla in Latin letters", () => {
  it("medicine names", () => {
    expect(transliterateBangla("নাপা")).toBe("napa");
    expect(transliterateBangla("সেকলো ২০")).toBe("seklo 20");
    expect(transliterateBangla("প্যারাসিটামল")).toBe("parasitaml");
    expect(transliterateBangla("ফিলমেট")).toBe("filmet");
    expect(transliterateBangla("ওয়ারফারিন")).toBe("warfarin");
    // য় typed as one letter or as two is the same.
    expect(transliterateBangla("\u09df")).toBe(
      transliterateBangla("\u09af\u09bc"),
    );
  });

  it("forms and units; Latin text is only normalised", () => {
    expect(transliterateBangla("নাপা ৫০০ মিগ্রা ট্যাবলেট")).toBe("napa 500 mg tab");
    expect(transliterateBangla("Napa ৫০০")).toBe("napa 500");
    expect(transliterateBangla("")).toBe("");
  });
});

describe("rows", () => {
  it("carry skeletons of brand, generic and company, not of the form", () => {
    expect(seclo).toEqual(expect.arrayContaining(["seclo", "~scl", "~amprjl"]));
    expect(seclo.filter((t) => t.startsWith("~"))).toHaveLength(3);
    expect([...seclo].sort()).toEqual(seclo);
  });

  it("a huge combination keeps its words and stays within the limit", () => {
    const generics = Array.from(
      { length: MAX_ROW_TOKENS - 10 },
      (_, i) =>
        `gen${String.fromCharCode(97 + (i % 26), 97 + (Math.floor(i / 26) % 26))}rtp`,
    );
    const tok = catalogTokens({ brand: "Multi", generics });
    expect(tok.length).toBeLessThanOrEqual(MAX_ROW_TOKENS);
    for (const g of generics) expect(tok).toContain(g);
  });
});

describe("query plans", () => {
  it("seklo finds Seclo, নাপা finds Napa", () => {
    expect(stageOf(seclo, "seklo")).toBe("phonetic");
    expect(stageOf(napa, "নাপা")).toBe("translit");
    expect(stageOf(seclo, "সেকলো ২০")).toBe("phonetic");
    expect(stageOf(zimax, "জিম্যাক্স ৫০০")).toBe("phonetic");
    expect(stageOf(napa, "প্যারাসিটামল")).toBe("phonetic");
    expect(stageOf(seclo, "skware omiprazol")).toBe("phonetic");
    expect(stageOf(zimax, "এজিথ্রোমাইসিন ৫০০")).toBe("phonetic");
  });

  it("form words and numbers are still matched as typed", () => {
    expect(stageOf(seclo, "seklo 20 cap")).toBe("phonetic");
    expect(stageOf(seclo, "seklo 20 capsu")).toBe("phonetic");
    expect(stageOf(seclo, "seklo 40")).toBeNull();
    expect(stageOf(seclo, "seklo tab")).toBeNull();
    expect(stageOf(napa, "নাপা ৫০০ মিগ্রা ট্যাবলেট")).toBe("translit");
    expect(stageOf(napa, "seklo")).toBeNull();
  });

  it("the plan as typed comes first and is unchanged", () => {
    for (const q of ["napa 500", "500 napa", "sec", "৫০০"]) {
      const [first] = planCatalogQueries(q);
      expect(first).toEqual({ stage: "exact", ...planCatalogQuery(q) });
    }
    expect(stageOf(seclo, "seclo 20")).toBe("exact");
    expect(planCatalogQueries("n")).toEqual([]);
    // Nothing to sound out: only the query as typed.
    expect(planCatalogQueries("500")).toHaveLength(1);
    // A "~" typed by hand is not a skeleton.
    expect(planCatalogQuery("~scl")?.lead).toBe("scl");
  });
});
