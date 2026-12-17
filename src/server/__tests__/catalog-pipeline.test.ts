import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CATALOG_SCHEMA_VERSION } from "@/lib/catalog";
import { MED_FORMS } from "@/lib/med-forms";
import { catalogChunkRow, catalogManifestSchema } from "@/schemas/catalog";
import {
  canonicalForms,
  MAPPED_FORM_IDS,
  mapForm,
} from "../../../scripts/catalog/forms";
import {
  fromOclConcept,
  type OclConcept,
  type RawRecord,
  readRawDir,
} from "../../../scripts/catalog/ocl";
import {
  Classifier,
  loadOverrides,
  type Overrides,
} from "../../../scripts/catalog/overrides";
import { parseGeneric } from "../../../scripts/catalog/parse";
import { buildCatalog } from "../../../scripts/catalog/pipeline";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import {
  CATALOG_COL,
  catalogChunk,
  catalogManifest,
  type StoredCatalogItem,
} from "../catalog/store";

vi.mock("server-only", () => ({}));

const FIXTURES = join(process.cwd(), "scripts", "catalog", "fixtures");
const SEED = join(process.cwd(), "scripts", "catalog", "overrides.json");

let mongo: TestMongo;
let overrides: Overrides;
let fixture: RawRecord[];

beforeAll(async () => {
  mongo = await startMongo();
  overrides = await loadOverrides([SEED, join(FIXTURES, "overrides.json")]);
  fixture = await readRawDir(FIXTURES);
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const items = () =>
  mongo.db.collection<StoredCatalogItem>(CATALOG_COL.items).find({}).toArray();
const byBrand = async (brand: string, strength?: string) =>
  (await items()).filter(
    (i) =>
      i.brand === brand && (strength === undefined || i.strength === strength),
  );

/** Every row of the live snapshot, read back through the endpoints' own functions. */
async function snapshotRows() {
  const manifest = await catalogManifest(mongo.db);
  if (!manifest) throw new Error("no catalog");
  expect(catalogManifestSchema.safeParse(manifest).success).toBe(true);
  const rows = [];
  for (const [n, c] of manifest.chunks.entries()) {
    const chunk = await catalogChunk(mongo.db, manifest.version, n);
    if (!chunk) throw new Error(`chunk ${n} missing`);
    expect(createHash("sha256").update(chunk.bytes).digest("hex")).toBe(
      c.sha256,
    );
    const lines = gunzipSync(chunk.bytes).toString("utf8").trim().split("\n");
    expect(lines.length).toBe(c.rows);
    for (const line of lines) {
      const parsed = catalogChunkRow.safeParse(JSON.parse(line));
      expect(parsed.success, line).toBe(true);
      if (parsed.success) rows.push(parsed.data);
    }
  }
  return { manifest, rows };
}

describe("form mapping (the Foundation forms table)", () => {
  it("points only at forms that exist, and maps the usual spellings", () => {
    const ids = new Set(MED_FORMS.map((f) => f.id));
    for (const id of MAPPED_FORM_IDS) expect(ids.has(id), id).toBe(true);
    expect(canonicalForms()).toHaveLength(MED_FORMS.length);
    const cases: Array<[string, string]> = [
      ["Tablet", "tab"],
      ["Film Coated Tablet", "tab-fc"],
      ["CAPSULE", "cap"],
      ["Powder for Suspension", "pfs"],
      ["Eye Drops", "eye-drops"],
      ["Ophthalmic Solution", "eye-drops"],
      ["Metered Dose Inhaler", "inhaler"],
      ["Oral Saline", "sachet"],
      ["Powder for Injection", "inj-powder"],
      ["Cartridge", "cartridge"],
      ["Extended Release Tablet", "tab-sr"],
      ["Sustained Release Capsule", "cap-sr"],
      ["Cream", "cream"],
    ];
    for (const [raw, id] of cases) expect(mapForm(raw).id, raw).toBe(id);
    expect(mapForm("Mystery Thing")).toEqual({ id: "other", known: false });
    expect(mapForm("Mystery Thing", { "mystery thing": "gel" }).id).toBe("gel");
  });
});

describe("generic text", () => {
  it("splits generics and strength", () => {
    expect(parseGeneric("Paracetamol 500 mg")).toEqual({
      generics: ["Paracetamol"],
      strength: "500 mg",
    });
    expect(
      parseGeneric("Amoxicillin Trihydrate 500mg + Clavulanic Acid 125 mg"),
    ).toEqual({
      generics: ["Amoxicillin", "Clavulanic Acid"],
      strength: "500 mg + 125 mg",
    });
    expect(parseGeneric("Paracetamol 120 mg/5 ml").strength).toBe(
      "120 mg/5 ml",
    );
    expect(parseGeneric("Omeprazole BP 20 mg").generics).toEqual([
      "Omeprazole",
    ]);
    expect(parseGeneric("Insulin Human 100 IU/ml").strength).toBe("100 IU/ml");
    expect(parseGeneric("Ciprofloxacin 0.3%").strength).toBe("0.3 %");
    expect(parseGeneric("")).toEqual({ generics: [], strength: "" });
  });

  it("reads thousands separators (BD / Indian grouping too) and keeps a decimal comma", () => {
    expect(parseGeneric("Cholecalciferol 20,000 IU")).toEqual({
      generics: ["Cholecalciferol"],
      strength: "20000 IU",
    });
    expect(parseGeneric("Heparin Sodium 5,000 IU/ml").strength).toBe(
      "5000 IU/ml",
    );
    expect(parseGeneric("Vitamin A 1,00,000 IU")).toEqual({
      generics: ["Vitamin A"],
      strength: "100000 IU",
    });
    expect(parseGeneric("Sodium Chloride 0,9 %").strength).toBe("0.9 %");
    expect(parseGeneric("Mometasone 0.1%").strength).toBe("0.1 %");
  });

  it("keeps every strength: generics listed with 'and' or a comma are separate, each with its own", () => {
    expect(
      parseGeneric("Amoxicillin 250 mg and Clavulanic Acid 62.5 mg"),
    ).toEqual({
      generics: ["Amoxicillin", "Clavulanic Acid"],
      strength: "250 mg + 62.5 mg",
    });
    // A 250/125 variant stays a different medicine.
    expect(
      parseGeneric("Amoxicillin 250 mg and Clavulanic Acid 125 mg").strength,
    ).toBe("250 mg + 125 mg");
    expect(parseGeneric("Paracetamol 500mg, Caffeine 65mg")).toEqual({
      generics: ["Paracetamol", "Caffeine"],
      strength: "500 mg + 65 mg",
    });
    // Two strengths in one part are both kept.
    expect(parseGeneric("Vitamin A 5000 IU Vitamin D3 400 IU").strength).toBe(
      "5000 IU + 400 IU",
    );
    // "and" inside a name, with one strength, is not split.
    expect(
      parseGeneric("Magnesium Hydroxide and Aluminium Hydroxide 400 mg")
        .generics,
    ).toHaveLength(1);
  });
});

describe("classification seed", () => {
  it("ships only antibiotics and clear OTC entries; narcotic and psychotropic stay empty, marked for review", async () => {
    const seed = JSON.parse(await readFile(SEED, "utf8"));
    expect(seed.classes.narcotic).toEqual([]);
    expect(seed.classes.psychotropic).toEqual([]);
    expect(seed.classes._needsReview).toMatch(/pharmacist \+ lawyer/);
    expect(Object.keys(seed.classes).sort()).toEqual(
      ["_needsReview", "antibiotic", "narcotic", "otc", "psychotropic"].sort(),
    );
  });

  it("classifies by generic and form, the stricter generic winning", () => {
    const c = new Classifier(overrides);
    expect(c.itemClass(["Paracetamol"], "tab")).toBe("otc");
    expect(c.itemClass(["Paracetamol"], "inj")).toBe("unknown");
    expect(c.itemClass(["Paracetamol", "Caffeine"], "tab")).toBe("unknown");
    expect(c.itemClass(["Amoxicillin"], "cap")).toBe("antibiotic");
    expect(c.itemClass(["Amoxicillin", "Clavulanic Acid"], "tab")).toBe(
      "antibiotic",
    );
    expect(c.itemClass(["Ciprofloxacin"], "eye-drops")).toBe("unknown");
    expect(
      c.itemClass(
        ["Sodium Chloride", "Potassium Chloride", "Sodium Citrate", "Glucose"],
        "sachet",
      ),
    ).toBe("otc");
    expect(c.itemClass(["Sodium Chloride"], "infusion")).toBe("unknown");
    expect(c.itemClass([], "tab")).toBe("unknown");
    // The mechanism supports the controlled classes (Phase 2), even though the seed has none.
    const extra = new Classifier({ classes: { narcotic: ["morphine"] } });
    expect(extra.itemClass(["Morphine Sulphate"], "inj")).toBe("narcotic");
  });
});

describe("the build pipeline", () => {
  let first: Map<string, string>;

  it("builds a versioned snapshot from the fixture", async () => {
    expect(fixture.length).toBeGreaterThanOrEqual(30);
    const report = await buildCatalog(mongo.db, fixture, overrides, {
      now: new Date("2026-12-01T00:00:00Z"),
    });
    expect(report).toMatchObject({
      version: 1,
      changed: true,
      retired: 0,
      review: 0,
      unmappedForms: {},
    });
    const { manifest, rows } = await snapshotRows();
    expect(manifest.version).toBe(1);
    expect(manifest.schema).toBe(CATALOG_SCHEMA_VERSION);
    const kinds = rows.map((r) => r.t);
    // Forms first, then companies, generics and items.
    expect(kinds.indexOf("item")).toBeGreaterThan(kinds.lastIndexOf("generic"));
    const shipped = rows.filter((r) => r.t === "item");
    expect(shipped.length).toBe(report.counts.items);
    // The registry's retired row is kept on the server but does not ship.
    const oldbrand = await byBrand("Oldbrand");
    expect(oldbrand[0].status).toBe("retired");
    expect(shipped.some((r) => r.brand === "Oldbrand")).toBe(false);

    const napa = shipped.find(
      (r) => r.brand === "Napa" && r.strength === "500 mg",
    );
    expect(napa).toMatchObject({
      formId: "tab",
      rx: "otc",
      status: "active",
      genericText: "Paracetamol",
    });
    expect(napa?.tok).toEqual(
      expect.arrayContaining([
        "napa",
        "500",
        "500mg",
        "tab",
        "paracetamol",
        "beximco",
      ]),
    );
    const seclo = shipped.find(
      (r) => r.brand === "Seclo" && r.strength === "20 mg",
    );
    expect(seclo).toMatchObject({ formId: "cap", rx: "unknown" });
    expect(seclo?.tok).toEqual(
      expect.arrayContaining(["omeprazole", "20", "cap", "square"]),
    );
    expect(shipped.find((r) => r.brand === "Zimax")?.rx).toBe("antibiotic");
    expect(shipped.find((r) => r.brand === "Orsaline-N")?.rx).toBe("otc");
    expect(
      shipped.find((r) => r.brand === "Mixtard 30 Penfill")?.coldChain,
    ).toBe(true);
    // The fixture's banned and recalled items (test data).
    expect(shipped.find((r) => r.brand === "Neoceptin R")?.status).toBe(
      "banned",
    );
    expect(shipped.find((r) => r.brand === "Moxacil")).toMatchObject({
      status: "recalled",
      recallBatchKeys: ["MX2301", "MX2302"],
    });
    // Every company and generic an item names ships with it.
    const ids = new Set(rows.map((r) => r.id));
    for (const r of shipped) {
      if (r.t !== "item") continue;
      expect(ids.has(r.companyId)).toBe(true);
      expect(ids.has(r.formId)).toBe(true);
      for (const g of r.genericIds) expect(ids.has(g)).toBe(true);
    }
    first = new Map((await items()).map((i) => [`${i.looseKey}`, i._id]));
  });

  it("a build with nothing new writes no version", async () => {
    const report = await buildCatalog(mongo.db, fixture, overrides);
    expect(report).toMatchObject({ changed: false, version: 1 });
    expect((await catalogManifest(mongo.db))?.version).toBe(1);
  });

  it("a second build matches ids, retires a removed row, queues a near miss, never reuses an id", async () => {
    const before = await items();
    const beforeIds = new Set(before.map((i) => i._id));
    const napaId = (await byBrand("Napa", "500 mg"))[0]._id;
    const cometId = (await byBrand("Comet"))[0]._id;
    const alatrolId = (await byBrand("Alatrol"))[0]._id;
    const changed = fixture
      // Comet left the registry.
      .filter((r) => r.brand !== "Comet")
      .map((r) => {
        // Napa got a DAR flag (one changed row).
        if (r.brand === "Napa" && r.genericRaw === "Paracetamol 500 mg")
          return { ...r, darFlag: "renewed" };
        // Alatrol is now spelled "Alatrole": nearly the same, never matched on its own.
        if (r.brand === "Alatrol") return { ...r, brand: "Alatrole" };
        return r;
      });
    const report = await buildCatalog(mongo.db, changed, overrides, {
      now: new Date("2027-01-01T00:00:00Z"),
    });
    expect(report).toMatchObject({
      version: 2,
      changed: true,
      added: 1,
      retired: 2,
    });
    expect(report.updated).toBe(1);
    expect(report.review).toBe(1);

    const napa = (await byBrand("Napa", "500 mg"))[0];
    expect(napa._id).toBe(napaId);
    expect(napa.v).toBe(2);
    expect(napa.dar[0].flag).toBe("renewed");
    expect((await byBrand("Comet"))[0]).toMatchObject({
      _id: cometId,
      status: "retired",
      v: 2,
    });
    expect((await byBrand("Alatrol"))[0]).toMatchObject({
      _id: alatrolId,
      status: "retired",
    });
    const alatrole = (await byBrand("Alatrole"))[0];
    expect(alatrole.status).toBe("active");
    expect(beforeIds.has(alatrole._id)).toBe(false);
    // Unchanged rows keep their id and the version they last changed in.
    const ace = (await byBrand("Ace"))[0];
    expect(ace._id).toBe(first.get(ace.looseKey));
    expect(ace.v).toBe(1);

    const queue = await mongo.db
      .collection(CATALOG_COL.review)
      .find({})
      .toArray();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      kind: "nearMiss",
      status: "open",
      existingId: alatrolId,
      newId: alatrole._id,
      distance: 1,
    });

    const { rows } = await snapshotRows();
    const shippedIds = new Set(
      rows.filter((r) => r.t === "item").map((r) => r.id),
    );
    expect(shippedIds.has(cometId)).toBe(false);
    expect(shippedIds.has(alatrole._id)).toBe(true);
  });

  it("an approved near miss keeps the old id (the operator's match), and a referenced retired row ships", async () => {
    const alatrolId = (await byBrand("Alatrol"))[0]._id;
    const cometId = (await byBrand("Comet"))[0]._id;
    // A shop still stocks Comet: its retired row ships so the device keeps showing it.
    await mongo.db.collection("pharmacyProducts").insertOne({
      _id: "p1:ph",
      storeId: "s1",
      productId: "p1",
      catalogId: cometId,
    } as never);
    const raw = fixture.find((r) => r.brand === "Alatrol") as RawRecord;
    const approved: Overrides = {
      ...overrides,
      matches: { [raw.key]: alatrolId },
    };
    const changed = fixture
      .filter((r) => r.brand !== "Comet")
      .map((r) => (r.brand === "Alatrol" ? { ...r, brand: "Alatrole" } : r));
    const report = await buildCatalog(mongo.db, changed, approved);
    expect(report.version).toBe(3);
    const now = (await items()).filter((i) => i.brand === "Alatrole");
    // The approved one is the old id, now active; the id made in build 2 is retired, never reused.
    expect(now.find((i) => i._id === alatrolId)?.status).toBe("active");
    expect(
      now
        .filter((i) => i._id !== alatrolId)
        .every((i) => i.status === "retired"),
    ).toBe(true);
    const { rows } = await snapshotRows();
    const comet = rows.find((r) => r.id === cometId);
    expect(comet).toMatchObject({ t: "item", status: "retired" });
  });

  it("reads OCL concepts as the registry sends them", () => {
    const concept: OclConcept = {
      uuid: "1",
      concept_class: "Drug",
      display_name: "X",
      retired: false,
      extras: {
        company: "Square Pharmaceuticals PLC",
        dar_number: "000-000-00",
        trade_name: "Xbrand",
        dosage_form: "Tablet",
        dar_quality_flag: "",
        generic_content_raw: "Paracetamol 500 mg",
      },
    };
    expect(fixture.every((r) => r.key.startsWith("ocl:fixture-"))).toBe(true);
    expect(fromOclConcept(concept)).toEqual({
      key: "ocl:1",
      source: "ocl",
      brand: "Xbrand",
      company: "Square Pharmaceuticals PLC",
      dar: "000-000-00",
      dosageForm: "Tablet",
      genericRaw: "Paracetamol 500 mg",
    });
    expect(
      fromOclConcept({ ...concept, concept_class: "Diagnosis" }),
    ).toBeNull();
    expect(fromOclConcept({ uuid: "2", extras: {} })).toBeNull();
  });
});

/** The database, with one write failing (a crash, a lost connection) at the given point. */
function failing(
  collection: string,
  method: "replaceOne" | "bulkWrite",
  when: (filter: unknown) => boolean = () => true,
): Db {
  const db = mongo.db;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "collection")
        return (name: string, ...rest: unknown[]) => {
          const col = target.collection(name, ...(rest as []));
          if (name !== collection) return col;
          return new Proxy(col, {
            get(c, p) {
              if (p === method)
                return (filter: unknown, ...args: unknown[]) =>
                  when(filter)
                    ? Promise.reject(new Error("connection lost"))
                    : (c[method] as (...a: unknown[]) => unknown).call(
                        c,
                        filter,
                        ...args,
                      );
              const v = Reflect.get(c, p);
              return typeof v === "function" ? v.bind(c) : v;
            },
          });
        };
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as Db;
}

describe("build safety", () => {
  const liveFixture = () => fixture.filter((r) => r.brand !== "Comet");

  it("a build that stopped before the manifest switch is published by the next one", async () => {
    const published = (await catalogManifest(mongo.db))?.version as number;
    const napa = (await byBrand("Napa", "500 mg"))[0];
    const ban: Overrides = {
      ...overrides,
      items: { ...overrides.items, [napa._id]: { status: "banned" } },
    };
    const alatrol = fixture.find((r) => r.brand === "Alatrol") as RawRecord;
    const alatrolId = (await byBrand("Alatrole")).find(
      (i) => i.status === "active",
    )?._id as string;
    const inputs = liveFixture().map((r) =>
      r.brand === "Alatrol" ? { ...r, brand: "Alatrole" } : r,
    );
    const withMatch: Overrides = {
      ...ban,
      matches: { [alatrol.key]: alatrolId },
    };
    // Items and tables are written, then the manifest switch fails.
    await expect(
      buildCatalog(
        failing(
          CATALOG_COL.meta,
          "replaceOne",
          (f) => (f as { _id?: string })._id === "current",
        ),
        inputs,
        withMatch,
      ),
    ).rejects.toThrow("connection lost");
    expect((await catalogManifest(mongo.db))?.version).toBe(published);
    expect((await byBrand("Napa", "500 mg"))[0].status).toBe("banned");

    // The same inputs again: the tables already look like the result, but it publishes.
    const report = await buildCatalog(mongo.db, inputs, withMatch);
    expect(report).toMatchObject({ changed: true, version: published + 1 });
    const { rows } = await snapshotRows();
    expect(rows.find((r) => r.id === napa._id)).toMatchObject({
      status: "banned",
    });
    expect(
      await mongo.db
        .collection(CATALOG_COL.meta)
        .findOne({ _id: "building" as never }),
    ).toBeNull();
    // And after that, nothing new: no version.
    expect((await buildCatalog(mongo.db, inputs, withMatch)).changed).toBe(
      false,
    );
  });

  it("a registry read cut short is refused instead of retiring most items; a dry run writes nothing", async () => {
    const published = (await catalogManifest(mongo.db))?.version as number;
    const before = await items();
    const partial = fixture.slice(0, 3);
    await expect(
      buildCatalog(mongo.db, partial, overrides, { massRetireMin: 5 }),
    ).rejects.toThrow(/Refusing to retire/);
    const dry = await buildCatalog(mongo.db, partial, overrides, {
      massRetireMin: 5,
      dryRun: true,
    });
    expect(dry).toMatchObject({ dryRun: true, changed: true });
    expect(dry.retired).toBeGreaterThan(5);
    // Nothing moved: same items, same manifest, no note of a build under way.
    expect(await items()).toEqual(before);
    expect((await catalogManifest(mongo.db))?.version).toBe(published);
    expect(
      await mongo.db
        .collection(CATALOG_COL.meta)
        .findOne({ _id: "building" as never }),
    ).toBeNull();
  });

  it("refuses to publish a row a device could not read; a long combination fits", async () => {
    const published = (await catalogManifest(mongo.db))?.version as number;
    const base = fixture.find((r) => r.brand === "Napa") as RawRecord;
    // A multivitamin-multimineral with 23 ingredients, each with a strength.
    const multi = Array.from(
      { length: 23 },
      (_, i) => `Ingredient${String.fromCharCode(65 + i)} ${100 + i} mg`,
    ).join(" + ");
    const longOne: RawRecord = {
      ...base,
      key: "ocl:fixture-multi",
      brand: "Multiplex",
      dar: "FIXTURE-MULTI",
      genericRaw: multi,
    };
    const report = await buildCatalog(
      mongo.db,
      [...liveFixture(), longOne],
      overrides,
    );
    expect(report.changed).toBe(true);
    const { rows } = await snapshotRows();
    const row = rows.find((r) => r.t === "item" && r.brand === "Multiplex");
    expect(row).toBeTruthy();
    expect((row as { genericIds: string[] }).genericIds).toHaveLength(23);

    // A row past even the raised limits stops the build, and nothing is published.
    const absurd: RawRecord = {
      ...longOne,
      key: "ocl:fixture-absurd",
      brand: "Absurdplex",
      dar: "FIXTURE-ABSURD",
      genericRaw: Array.from(
        { length: 70 },
        (_, i) => `Thing${i.toString(36)}x ${i + 1} mg`,
      ).join(" + "),
    };
    await expect(
      buildCatalog(mongo.db, [...liveFixture(), longOne, absurd], overrides),
    ).rejects.toThrow(/could not read/);
    expect((await catalogManifest(mongo.db))?.version).toBe(published + 1);
  });
});
