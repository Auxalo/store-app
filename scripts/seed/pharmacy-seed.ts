import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "mongodb";
import type { LocalContext } from "@/commands/local/registry";
import { type CommandCall, runCommands } from "@/commands/local/run";
import { StoreDB } from "@/db/local/db";
import { getDeviceId, getMeta, setMeta } from "@/db/local/meta";
import type { Batch, CatalogItemRow, Product } from "@/db/local/types";
import { getDb } from "@/db/server/mongo";
import { CATALOG_META, getCatalogDb } from "@/features/pharmacy/catalog/db";
import {
  type AllocLine,
  allocateCart,
  avgCost,
  quarantineBatchId,
} from "@/lib/batches";
import type { PharmacyPolicy } from "@/lib/business-type";
import {
  medicineAliases,
  medicineName,
  type RxClass,
  rxRank,
} from "@/lib/catalog";
import { clearanceDiscount, lineClearanceBp } from "@/lib/clearance";
import { AUDIT_SETTING, SETUP_SETTING } from "@/lib/constants";
import { lineDefaultBp } from "@/lib/discount-cap";
import { addDays, daysInMonth, daysLeft } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { medFormById } from "@/lib/med-forms";
import { levelPrice } from "@/lib/packs";
import { dueDateAfter, purchaseTotals } from "@/lib/purchase-math";
import { computeTotals, roundingFor } from "@/lib/sale-math";
import { startOfStoreDay } from "@/lib/time";
import { tpUnitCost } from "@/lib/tp-modes";
import type { UnitCode } from "@/lib/units";
import { dayKey } from "@/reports/compute";
import {
  CATALOG_COL,
  ensureCatalogIndexes,
  invalidateCatalogCache,
  type StoredCatalogItem,
  type StoredCatalogMeta,
} from "@/server/catalog/store";
import { getSyncDeps } from "@/server/deps";
import { registerDevice } from "@/server/devices";
import { createStoreWithOwner } from "@/server/onboarding";
import { createStaffMember } from "@/server/staff-admin";
import { handlePull } from "@/server/sync/pull";
import { handlePush } from "@/server/sync/push";
import { syncOnce } from "@/sync/engine";
import type { SyncTransport } from "@/sync/transport";
import { mapForm } from "../catalog/forms";
import { readRawDir } from "../catalog/ocl";
import { loadOverrides } from "../catalog/overrides";
import { parseGeneric } from "../catalog/parse";
import { buildCatalog } from "../catalog/pipeline";
import {
  BATCH_FORMATS,
  CATALOG_ONLY,
  CATEGORIES,
  COMPANIES,
  COMPANY_SHORTS,
  type CompanyCode,
  CUSTOMERS,
  DEFAULT_BATCH_FORMAT,
  DOCTORS,
  EXPIRY_STORIES,
  type ExpiryStory,
  GOODS,
  MEDICINES,
  MONTHLY_EXPENSES,
  OWNER,
  PHARMACY_POLICY,
  PHARMACY_PROFILE,
  RECEIPT_FOOTER,
  RUNNING_LOW,
  type SeedGoods,
  type SeedMedicine,
  SHORT_LIST,
  STAFF,
  STORE_PROFILE,
  SUPPLIERS,
} from "./pharmacy-catalog";

/**
 * Builds a demo PHARMACY with 60 days of believable history ending today, the way scripts/seed/seed.ts
 * builds the demo grocery: the app's own commands, run on a (simulated) device with a simulated clock
 * and sent through the real sync code to MongoDB. Every sale takes its batches as the counter does
 * (allocateCart: first expiry first), so stock, batches, dues, registers and reports are what the app
 * itself would have produced.
 *
 *   pnpm db:seed:pharmacy            create the demo pharmacy (does nothing if it already exists)
 *   pnpm db:seed:pharmacy --reset    delete the demo pharmacy (only the one this script made) and
 *                                    create it again
 *   --allow-remote                   needed for a database that is not on this computer
 *
 * The medicine catalog: when the database has none (or only this demo's own), the medicines of
 * pharmacy-catalog.ts are written as registry files to .data/pharmacy-demo-catalog (the shape of
 * scripts/catalog/fixtures) and built with the real pipeline. A database with a real catalog keeps it
 * untouched: the demo's medicines are linked to it where they are found there.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAYS = 60;
/** Written on the store: the only shop this script ever deletes. */
const DEMO_MARK = "pharmacy-seed";
const CATALOG_DIR = ".data/pharmacy-demo-catalog";
const DAR_PREFIX = "DEMO-";
const taka = (n: number) => Math.round(n * 100);
const milli = (n: number) => Math.round(n * 1000);
const wholeTaka = (poisha: number) => Math.round(poisha / 100) * 100;

// --- a repeatable "random" so the demo is the same every time (for one date) ---
type Rng = () => number;
function rng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(1971);
const chance = (p: number, r: Rng = rand) => r() < p;
const between = (lo: number, hi: number, r: Rng = rand) =>
  lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(items: readonly T[], r: Rng = rand): T =>
  items[Math.floor(r() * items.length)];
function weighted<T>(
  items: readonly T[],
  weight: (item: T) => number,
  r: Rng = rand,
): T {
  const total = items.reduce((sum, item) => sum + weight(item), 0);
  let roll = r() * total;
  for (const item of items) {
    roll -= weight(item);
    if (roll <= 0) return item;
  }
  return items[items.length - 1];
}

// --- the simulated clock: commands and the server stamp records with "now", so "now" is set ---
const RealDate = Date;
let fixedNow: number | null = null;
class SimulatedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(fixedNow ?? RealDate.now());
    else super(...(args as [number]));
  }
  static now() {
    return fixedNow ?? RealDate.now();
  }
}
globalThis.Date = SimulatedDate as unknown as DateConstructor;
async function at<T>(time: number, work: () => Promise<T>): Promise<T> {
  const before = fixedNow;
  fixedNow = Math.min(time, RealDate.now());
  try {
    return await work();
  } finally {
    fixedNow = before;
  }
}

// ---------------------------------------------------------------------------------------------
// Which database

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The hosts of a MongoDB address (never printed: the address may hold a password). */
function hostsOf(uri: string): string[] {
  const rest = uri.replace(/^mongodb(\+srv)?:\/\//, "").split(/[/?]/)[0];
  return rest
    .slice(rest.lastIndexOf("@") + 1)
    .split(",")
    .map((h) => h.trim().replace(/:\d+$/, "").toLowerCase());
}

/** Refuses a database that is not on this computer, unless told otherwise. */
function checkDatabase() {
  const uri = process.env.MONGODB_URI ?? "";
  if (!uri) throw new Error("MONGODB_URI is not set.");
  const local =
    uri.startsWith("mongodb://") &&
    hostsOf(uri).every((h) => LOCAL_HOSTS.has(h));
  if (local) return;
  if (!process.argv.includes("--allow-remote"))
    throw new Error(
      "MONGODB_URI is not a database on this computer. The demo pharmacy is only made in a local database (pnpm db:dev); pass --allow-remote if you really mean this one.",
    );
  if (!process.env.SEED_PHARMACY_PASSWORD)
    throw new Error(
      "Set SEED_PHARMACY_PASSWORD: the demo's default passwords are not used outside this computer.",
    );
}
const passwordOf = (person: { password: string }) =>
  process.env.SEED_PHARMACY_PASSWORD || person.password;

// ---------------------------------------------------------------------------------------------
// The medicine catalog

const darOf = (i: number) =>
  `${DAR_PREFIX}${String(i + 1).padStart(4, "0")}-00`;

/** Writes the demo's medicines as a registry export: what scripts/catalog/fixtures holds. */
async function writeCatalogInput() {
  const all = [...MEDICINES, ...CATALOG_ONLY];
  const concepts = all.map((m, i) => ({
    uuid: `pharmacy-demo-${String(i + 1).padStart(4, "0")}`,
    concept_class: "Drug",
    display_name: m.brand,
    retired: false,
    extras: {
      company: COMPANIES[m.company],
      dar_number: darOf(i),
      trade_name: m.brand,
      dosage_form: m.form,
      dar_quality_flag: "",
      generic_content_raw: m.generic,
    },
  }));
  const overrides = {
    _comment:
      "DEMO DATA (scripts/seed/pharmacy-catalog.ts): classes chosen for a demo, not a regulatory list.",
    items: Object.fromEntries(
      all.map((m, i) => [`dar:${darOf(i)}`, { rx: m.rx }]),
    ),
    companies: Object.fromEntries(
      Object.entries(COMPANY_SHORTS).map(([code, short]) => [
        COMPANIES[code as CompanyCode],
        { short },
      ]),
    ),
  };
  await mkdir(CATALOG_DIR, { recursive: true });
  await writeFile(
    join(CATALOG_DIR, "demo-medicines.ocl.json"),
    `${JSON.stringify(concepts, null, 2)}\n`,
  );
  await writeFile(
    join(CATALOG_DIR, "overrides.json"),
    `${JSON.stringify(overrides, null, 2)}\n`,
  );
}

/** Builds the demo catalog, unless the database has a real one (which is never touched). */
async function prepareCatalog(db: Db) {
  const items = db.collection<StoredCatalogItem>(CATALOG_COL.items);
  const foreign = await items.findOne({
    "dar.no": { $not: new RegExp(`^${DAR_PREFIX}`) },
  } as never);
  if (foreign) {
    console.log(
      "This database has its own medicine catalog: it is kept as is.",
    );
    return;
  }
  await writeCatalogInput();
  await ensureCatalogIndexes(db);
  const report = await buildCatalog(
    db,
    await readRawDir(CATALOG_DIR),
    await loadOverrides([
      "scripts/catalog/overrides.json",
      join(CATALOG_DIR, "overrides.json"),
    ]),
    // Only ever this demo's own rows (checked above), so an edited list may retire some.
    { allowMassRetire: true },
  );
  const unmapped = Object.keys(report.unmappedForms);
  if (unmapped.length > 0)
    throw new Error(`Dosage forms the catalog does not know: ${unmapped}`);
  invalidateCatalogCache(db);
}

const looseKey = (brand: string, strength: string, formId: string) =>
  [brand, strength, medFormById(formId)?.base ?? formId]
    .join("|")
    .toLowerCase()
    .replace(/\s+/g, "");

/** The catalog on the simulated device, and a way to find the shop's medicines in it. */
async function loadCatalog(db: Db) {
  const [rows, companies, meta] = await Promise.all([
    db
      .collection<StoredCatalogItem>(CATALOG_COL.items)
      .find({ status: "active" } as never)
      .toArray(),
    db
      .collection<{ _id: string; name: string; short?: string }>(
        CATALOG_COL.companies,
      )
      .find()
      .toArray(),
    db
      .collection<StoredCatalogMeta>(CATALOG_COL.meta)
      .findOne({ _id: "current" }),
  ]);
  const device = getCatalogDb();
  await device.items.bulkPut(
    rows.map(
      ({
        _id,
        matchKey: _m,
        looseKey: _l,
        rawKeys: _r,
        hash: _h,
        updatedAt: _u,
        ...row
      }) => ({ id: _id, ...row }) as unknown as CatalogItemRow,
    ),
  );
  await device.meta.put({
    key: CATALOG_META.state,
    value: { version: meta?.version ?? 0 },
  } as never);
  const byDar = new Map(rows.flatMap((r) => r.dar.map((d) => [d.no, r])));
  const byLoose = new Map(
    rows.map((r) => [looseKey(r.brand, r.strength, r.formId), r]),
  );
  return {
    companyShort: new Map(companies.map((c) => [c._id, c.short || c.name])),
    byBrand: (brand: string) => rows.find((r) => r.brand === brand),
    find: (m: SeedMedicine, i: number) =>
      byDar.get(darOf(i)) ??
      byLoose.get(
        looseKey(m.brand, parseGeneric(m.generic).strength, mapForm(m.form).id),
      ),
  };
}

// ---------------------------------------------------------------------------------------------
// What is on the shelves, and how it is bought

interface Item {
  id: string;
  name: string;
  weight: number;
  style: SeedMedicine["style"];
  unit: UnitCode;
  /** Base units in a strip / a box (0: none). */
  strip: number;
  box: number;
  /** The printed price: poisha for `mrpPer` base units. */
  mrp: number;
  mrpPer: number;
  /** What the shop pays, as a share of MRP. */
  tpShare: number;
  med?: SeedMedicine;
  goods?: SeedGoods;
  companyId?: string;
  rx: RxClass;
  generic: string;
  supplier: number;
  story?: ExpiryStory;
  /** Nothing new comes in towards the end. */
  runsLow: boolean;
  /** Base units sold on an average day (worked out from the buying below). */
  daily: number;
  /** The last lots bought (a supplier often brings the same lot twice). */
  lastLot?: { batchNo: string; expiry: string; mrp: number };
}

interface Want {
  item: Item;
  unit: UnitCode;
  factor: number;
  /** Whole units of `unit`. */
  qty: number;
}

/** What one customer asks for of an item. */
function wantOf(item: Item, r: Rng): Want {
  const { strip, box, style, unit } = item;
  const loose = (qty: number): Want => ({ item, unit, factor: 1, qty });
  const strips = (qty: number): Want =>
    strip > 0 ? { item, unit: "strip", factor: strip, qty } : loose(qty);
  if (style === "many") return loose(pick([2, 3, 5, 5, 5, 10, 10], r));
  if (style === "single" || (strip === 0 && box === 0))
    return strips(chance(0.08, r) ? 2 : 1);
  if (strip === 0)
    // Small pieces in a box (ampoules, a pot of 30): the pot or a few.
    return chance(0.55, r) && item.mrpPer * box <= 40
      ? { item, unit: "box", factor: box, qty: 1 }
      : loose(pick([1, 2, 3, 5], r));
  const course = item.rx === "antibiotic";
  if (style === "chronic") {
    if (box > 0 && box <= 60 && chance(0.3, r))
      return { item, unit: "box", factor: box, qty: 1 };
    return chance(0.1, r)
      ? loose(
          pick(
            [5, 6, 7].filter((n) => n < strip),
            r,
          ),
        )
      : strips(pick([2, 3, 3, 3, 4, 5, 6, 10], r));
  }
  if (course)
    return chance(0.15, r) && strip > 3
      ? loose(3)
      : strips(pick([1, 2, 2, 2], r));
  return chance(0.25, r) && strip >= 10
    ? loose(pick([2, 3, 4, 5, 6], r))
    : strips(pick([1, 1, 2, 2, 2, 3], r));
}

const basketSize = (r: Rng) =>
  weighted([1, 2, 3, 4, 5, 6], (n) => [30, 30, 21, 12, 5, 2][n - 1], r);
/** Bills on a day: 68–100, fewer on Friday. */
const billsOf = (friday: boolean, r: Rng) =>
  Math.max(52, Math.round(between(68, 100, r) * (friday ? 0.8 : 1)));

/** Bills by the hour: a morning and a bigger evening peak, a quiet afternoon. */
const HOURS: Array<[hour: number, weekday: number, friday: number]> = [
  [8, 3, 1],
  [9, 7, 4],
  [10, 10, 9],
  [11, 11, 10],
  [12, 8, 4],
  [13, 5, 1],
  [14, 4, 2],
  [15, 4, 4],
  [16, 5, 6],
  [17, 8, 9],
  [18, 11, 11],
  [19, 13, 13],
  [20, 13, 12],
  [21, 10, 9],
  [22, 5, 4],
];

/** Average base units sold a day, by trying out the buying above many times. */
function estimateDemand(items: Item[]) {
  const r = rng(52);
  const sold = new Map<Item, number>();
  const trials = 40_000;
  for (let i = 0; i < trials; i++) {
    const w = wantOf(
      weighted(items, (x) => x.weight, r),
      r,
    );
    sold.set(w.item, (sold.get(w.item) ?? 0) + w.qty * w.factor);
  }
  const linesADay = 82 * 2.35;
  for (const item of items)
    item.daily = ((sold.get(item) ?? 1) / trials) * linesADay;
}

/** A batch number as this maker prints them. */
function batchNoOf(company: CompanyCode, made: string): string {
  const [y, m] = made.split("-");
  const letters = "ABCDEFGHKLMNPRSTX";
  return (BATCH_FORMATS[company] ?? DEFAULT_BATCH_FORMAT)
    .replace("YY", y.slice(2))
    .replace("Y", y.slice(3))
    .replace("MM", m)
    .replace(/N(?!R)/g, () => String(between(0, 9)))
    .replace(/L/g, () => pick([...letters]));
}
const monthEnd = (ymd: string) => {
  const [y, m] = ymd.split("-").map(Number);
  return `${ymd.slice(0, 7)}-${String(daysInMonth(y, m)).padStart(2, "0")}`;
};
const monthStart = (ymd: string) => `${ymd.slice(0, 7)}-01`;
/**
 * When the old batch of a story expires. A pack says only month and year, which means the last day of
 * that month: the month end nearest to `days` from today, and for one already expired the last month
 * end at least that long ago.
 */
function storyExpiry(days: number, today: string) {
  const wanted = addDays(today, days);
  const after = monthEnd(wanted);
  if (after === wanted) return wanted;
  const before = addDays(monthStart(wanted), -1);
  if (days < 0) return before;
  return before > addDays(today, 3) &&
    daysLeft(wanted, before) <= daysLeft(after, wanted)
    ? before
    : after;
}

// ---------------------------------------------------------------------------------------------

async function main() {
  const started = RealDate.now();
  checkDatabase();
  const reset = process.argv.includes("--reset");
  const db = await getDb();
  const deps = await getSyncDeps();

  const existing = await db
    .collection("user")
    .findOne({ username: OWNER.username });
  if (existing) {
    if (!reset) {
      console.log(
        `The demo pharmacy already exists (login: ${OWNER.username}). Use "pnpm db:seed:pharmacy --reset" to rebuild it.`,
      );
      return;
    }
    await wipeDemoStore(db, String(existing.storeId));
    console.log("Old demo pharmacy deleted.");
  }
  for (const p of STAFF)
    if (await db.collection("user").findOne({ username: p.username }))
      throw new Error(`The username ${p.username} belongs to another shop.`);

  await prepareCatalog(db);
  const catalog = await loadCatalog(db);

  // --- the shop, its people, and the device that "worked" for the two months ---
  const { storeId, userId: ownerId } = await createStoreWithOwner(
    {
      ...OWNER,
      password: passwordOf(OWNER),
      businessType: "pharmacy",
    } as never,
    { mode: "free" },
  );
  await db
    .collection("stores")
    .updateOne({ _id: storeId } as never, { $set: { demoSeed: DEMO_MARK } });
  const staffId: Record<string, string> = {};
  for (const { key, ...person } of STAFF)
    staffId[key] = (
      await createStaffMember(db, storeId, {
        ...person,
        password: passwordOf(person),
      })
    ).id;

  const local = new StoreDB(`seed-${newId()}`);
  const deviceId = await getDeviceId(local);
  const reg = await registerDevice(db, {
    storeId,
    userId: ownerId,
    deviceId,
    name: "কাউন্টারের কম্পিউটার (ডেমো)",
    existing: { ok: false, reason: "missing" },
  });
  await setMeta(local, "deviceCode", reg.code);
  await setMeta(local, "storeId", storeId);

  const ctxOf = (
    role: "owner" | "manager" | "cashier",
    actorUserId: string,
  ): LocalContext => ({ storeId, actorUserId, role, deviceId });
  const owner = ctxOf("owner", ownerId);
  const manager = ctxOf("manager", staffId.manager);
  const morning = ctxOf("cashier", staffId.morning);
  const evening = ctxOf("cashier", staffId.evening);
  const runAll = (ctx: LocalContext, time: number, calls: CommandCall[]) =>
    at(time, () => runCommands(local, ctx, calls));
  const run = (
    ctx: LocalContext,
    time: number,
    type: CommandCall["type"],
    input: unknown,
  ) => runAll(ctx, time, [{ type, input }]);

  const transport: SyncTransport = {
    push: async (request) =>
      JSON.parse(
        JSON.stringify(
          await handlePush(
            deps,
            { storeId, deviceId },
            JSON.parse(JSON.stringify(request)),
          ),
        ),
      ),
    pull: async (cursor) =>
      JSON.parse(JSON.stringify(await handlePull(deps.db, storeId, cursor))),
  };
  /** Sends everything (and fetches what is new), with the server's clock at `time` too. */
  const sync = (time: number, skipPull = false) =>
    at(time, async () => {
      for (let i = 0; i < 20; i++) {
        await syncOnce(local, transport, {
          deviceId,
          appVersion: "1.0.0",
          skipPull,
          now: () => Date.now() + i * HOUR,
        });
        const waiting = await local.outbox
          .where("status")
          .anyOf("pending", "syncing")
          .count();
        if (waiting === 0) {
          const refused = await local.outbox
            .where("status")
            .anyOf("failed", "conflict")
            .toArray();
          if (refused.length > 0)
            throw new Error(
              `The server refused ${refused.length} operation(s): ${refused
                .slice(0, 5)
                .map((o) => `${o.type} ${o.lastError}`)
                .join("; ")}`,
            );
          // Sent and answered: a real device clears these too.
          await local.outbox.clear();
          return;
        }
      }
      throw new Error("could not finish syncing the demo data");
    });

  const today = dayKey(RealDate.now());
  const dayStart = (daysAgo: number) =>
    startOfStoreDay(RealDate.now() - daysAgo * DAY).getTime();
  const firstDay = dayStart(DAYS - 1);
  const firstYmd = dayKey(firstDay + HOUR);
  const nowLimit = RealDate.now() - MINUTE;

  // --- day 1, before opening: set the shop up ---
  const t0 = firstDay + 6 * HOUR;
  const { licenceDays, pharmacist, ...profile } = PHARMACY_PROFILE;
  const settings: Array<[string, unknown]> = [
    ["store.profile", STORE_PROFILE],
    ["receipt.footer", RECEIPT_FOOTER],
    // The demo shows the audit trail, so it is switched on (real shops start with it off).
    [AUDIT_SETTING, true],
    [
      "pharmacy.profile",
      {
        ...profile,
        drugLicenceExpiry: addDays(today, licenceDays),
        pharmacists: [{ ...pharmacist, from: addDays(firstYmd, -400) }],
      },
    ],
    ["pharmacy.policy", PHARMACY_POLICY],
    [SETUP_SETTING, new RealDate(t0).toISOString()],
  ];
  for (const [i, [key, value]] of settings.entries())
    await run(owner, t0 + i * 1000, "setting.set", { key, value });

  const categoryId = new Map<string, string>();
  for (const [i, c] of CATEGORIES.entries()) {
    const id = newId();
    categoryId.set(c.key, id);
    await run(owner, t0 + 10_000 + i * 1000, "category.create", {
      id,
      name: c.name,
      description: "",
    });
  }

  // --- the things on the shelves ---
  const supplierOf = (code: CompanyCode) =>
    SUPPLIERS.findIndex((s) => s.companies.includes(code));
  const goodsSupplier = SUPPLIERS.findIndex((s) => s.goods);
  const companyIds = new Map<CompanyCode, string>();
  const unlinked: string[] = [];
  const storyOf = (brand: string, generic: string) => {
    const s = EXPIRY_STORIES.find(
      (x) => x.brand === brand && (!x.generic || generic.startsWith(x.generic)),
    );
    return s && { ...s, days: daysLeft(storyExpiry(s.days, today), today) };
  };
  const meds: Array<{ item: Item; row: StoredCatalogItem | undefined }> = [];
  for (const [i, m] of MEDICINES.entries()) {
    const row = catalog.find(m, i);
    if (row) companyIds.set(m.company, row.companyId);
    else unlinked.push(m.brand);
    const form = medFormById(row?.formId ?? mapForm(m.form).id);
    const strength = row?.strength ?? parseGeneric(m.generic).strength;
    const strip = m.strip > 1 ? m.strip : 0;
    const supplier = supplierOf(m.company);
    const s = SUPPLIERS[supplier];
    meds.push({
      row,
      item: {
        id: newId(),
        name: medicineName({
          brand: row?.brand ?? m.brand,
          strength,
          formAbbr: form?.abbr ?? "",
        }),
        weight: m.weight,
        style: m.style,
        unit: (form?.base ?? "pcs") as UnitCode,
        strip,
        box: m.box,
        mrp: taka(m.mrp),
        mrpPer: strip || 1,
        tpShare: s.commissionBp
          ? 1 - s.commissionBp / 10_000
          : 0.85 + rand() * 0.03,
        med: m,
        companyId: row?.companyId,
        rx: m.rx,
        generic:
          row?.genericText ?? parseGeneric(m.generic).generics.join(" + "),
        supplier,
        story: storyOf(m.brand, m.generic),
        runsLow: RUNNING_LOW.includes(m.brand),
        daily: 0,
      },
    });
  }
  const goods: Item[] = GOODS.map((g) => ({
    id: newId(),
    name: g.name,
    weight: g.weight,
    style: g.style,
    unit: g.unit,
    strip: 0,
    box: 0,
    mrp: taka(g.sell),
    mrpPer: 1,
    tpShare: g.buy / g.sell,
    goods: g,
    rx: "otc",
    generic: "",
    supplier: goodsSupplier,
    runsLow: false,
    daily: 0,
  }));
  const items = [...meds.map((m) => m.item), ...goods];
  const itemById = new Map(items.map((i) => [i.id, i]));
  estimateDemand(items);
  for (const s of EXPIRY_STORIES)
    if (!items.some((i) => i.story?.brand === s.brand))
      throw new Error(`No medicine for the expiry story of ${s.brand}`);

  const stripOf = (i: Item) => i.strip || 1;
  const threshold = (i: Item) =>
    Math.max(1, Math.round((i.daily * 4) / stripOf(i))) * stripOf(i);
  /** What `base` units of it cost the shop, in poisha. */
  const costOf = (i: Item, base: number, mrp = i.mrp) =>
    Math.max(1, Math.round((mrp * i.tpShare * base) / i.mrpPer));

  for (const [i, { item, row }] of meds.entries()) {
    const m = item.med as SeedMedicine;
    const parsed = parseGeneric(m.generic);
    await run(owner, t0 + 60_000 + i * 1000, "medicine.create", {
      product: {
        id: item.id,
        name: item.name,
        nameBn: "",
        sku: "",
        barcode: "",
        categoryId: categoryId.get(m.category) ?? null,
        unit: item.unit,
        purchasePrice: costOf(item, 1),
        sellingPrice: levelPrice(item.mrp, item.mrpPer, 1),
        lowStockThreshold: milli(threshold(item)),
        isActive: true,
        packs: [
          ...(item.strip ? [{ unit: "strip", base: item.strip }] : []),
          ...(item.box > Math.max(1, item.strip)
            ? [{ unit: "box", base: item.box }]
            : []),
        ],
        mrp: item.mrp,
        mrpPer: item.mrpPer,
        aliases: medicineAliases({
          generic: item.generic,
          strength: row?.strength ?? parsed.strength,
          company: row
            ? catalog.companyShort.get(row.companyId)
            : COMPANIES[m.company],
        }),
      },
      pharmacy: {
        shelf: m.shelf,
        coldChain: m.shelf === "ফ্রিজ",
        ...(row
          ? {
              catalogId: row._id,
              genericIds: row.genericIds,
              companyId: row.companyId,
              formId: row.formId,
              catalogSeenV: row.v,
              rxClass: rxRank(m.rx) > rxRank(row.rx) ? m.rx : row.rx,
            }
          : {
              catalogId: null,
              generic: item.generic,
              strength: parsed.strength,
              form: m.form,
              company: COMPANIES[m.company],
              rxClass: m.rx,
            }),
      },
    });
  }
  for (const [i, item] of goods.entries()) {
    const g = item.goods as SeedGoods;
    await run(owner, t0 + 400_000 + i * 1000, "product.create", {
      id: item.id,
      name: g.name,
      nameBn: "",
      categoryId: categoryId.get(g.category) ?? null,
      unit: g.unit,
      sku: `G${String(i + 1).padStart(3, "0")}`,
      purchasePrice: taka(g.buy),
      sellingPrice: taka(g.sell),
      lowStockThreshold: milli(threshold(item)),
      isActive: true,
      openingStock: milli(Math.max(3, Math.ceil(item.daily * between(14, 24)))),
      openingMovementId: newId(),
    });
  }

  // --- suppliers and customers, with what was owed before ---
  const supplierIds: string[] = [];
  for (const [i, s] of SUPPLIERS.entries()) {
    const id = newId();
    supplierIds.push(id);
    await run(owner, t0 + 500_000 + i * 1000, "supplier.create", {
      id,
      name: s.name,
      phone: s.phone,
      contactPerson: s.contactPerson,
      address: s.address,
      notes: `বাকির মেয়াদ ${s.creditDays.toLocaleString("bn-BD")} দিন`,
      tpMode: s.tpMode,
      ...(s.vatBp ? { vatBp: s.vatBp } : {}),
      ...(s.commissionBp ? { commissionBp: s.commissionBp } : {}),
      companyIds: s.companies.flatMap((c) => companyIds.get(c) ?? []),
    });
    if (s.previousDue)
      await run(owner, t0 + 520_000 + i * 1000, "party.openingBalance", {
        id: newId(),
        partyType: "supplier",
        partyId: id,
        amount: taka(s.previousDue),
        note: "আগের হিসাব",
      });
  }
  const customers = CUSTOMERS.map((c) => ({ ...c, id: newId() }));
  // Most were in the old khata; the rest join over the two months.
  const joined = customers.map((_, i) => (i < 44 ? 0 : between(2, DAYS - 3)));
  const addCustomer = async (i: number, time: number) => {
    const c = customers[i];
    await run(owner, time, "customer.create", {
      id: c.id,
      name: c.name,
      phone: c.phone,
      address: c.address,
      ...(c.discountBp ? { discountBp: c.discountBp } : {}),
    });
    if (c.previousDue)
      await run(owner, time + 500, "party.openingBalance", {
        id: newId(),
        partyType: "customer",
        partyId: c.id,
        amount: taka(c.previousDue),
        note: "আগের হিসাব",
      });
  };
  for (const [i] of customers.entries())
    if (joined[i] === 0) await addCustomer(i, t0 + 540_000 + i * 1000);

  // --- opening stock: two or three weeks of everything, in batches ---
  const usedBatchNos = new Set<string>();
  const newLot = (
    item: Item,
    receivedOn: string,
    minDays: number,
    maxDays: number,
  ) => {
    const expiry = monthEnd(addDays(receivedOn, between(minDays, maxDays)));
    const life = pick([730, 730, 1095]);
    let made = monthStart(addDays(expiry, -life));
    if (made >= receivedOn) made = monthStart(addDays(receivedOn, -60));
    return { ...lotNo(item, made), expiry, mfgDate: made };
  };
  const lotNo = (item: Item, made: string) => {
    for (;;) {
      const batchNo = batchNoOf((item.med as SeedMedicine).company, made);
      if (usedBatchNos.has(batchNo)) continue;
      usedBatchNos.add(batchNo);
      return { batchNo };
    }
  };
  const opening: unknown[] = [];
  const openingLine = (
    item: Item,
    strips: number,
    lot: { batchNo: string; expiry: string; mfgDate: string },
  ) =>
    opening.push({
      productId: item.id,
      productName: item.name,
      unit: item.strip ? "strip" : item.unit,
      factor: stripOf(item),
      qty: milli(strips),
      ...lot,
      mrp: item.mrp,
      mrpPer: item.mrpPer,
      unitCost: costOf(item, stripOf(item)),
    });
  for (const { item } of meds) {
    const perStrip = stripOf(item);
    if (item.story) {
      // The old batch: sold first, but there is too much of it to finish in time.
      const expiry = addDays(today, item.story.days);
      const sellingDays = Math.min(DAYS, daysLeft(expiry, firstYmd));
      const made = monthStart(addDays(expiry, -730));
      openingLine(
        item,
        Math.ceil((item.daily * sellingDays * 1.05) / perStrip) +
          item.story.left,
        { ...lotNo(item, made), expiry, mfgDate: made },
      );
    }
    const strips = Math.max(2, (item.daily * between(12, 22)) / perStrip);
    const first = Math.ceil(strips * (item.story ? 0.5 : 0.4 + rand() * 0.3));
    openingLine(item, first, newLot(item, firstYmd, 190, 420));
    if (!item.story && strips - first >= 2)
      openingLine(
        item,
        Math.ceil(strips - first),
        newLot(item, firstYmd, 430, 800),
      );
  }
  await run(owner, t0 + 700_000, "stock.opening", {
    id: newId(),
    lines: opening,
    note: "শুরুর মজুদ",
  });
  await sync(t0 + 710_000);

  // -------------------------------------------------------------------------------------------
  // Selling

  const policy: Pick<
    PharmacyPolicy,
    "defaultDiscountBp" | "companyMaxDiscountBp"
  > = {
    defaultDiscountBp: PHARMACY_POLICY.defaultDiscountBp,
    companyMaxDiscountBp: {},
  };
  const batchesOf = (productId: string): Promise<Batch[]> =>
    local.batches.where("productId").equals(productId).toArray();
  const productOf = async (id: string): Promise<Product> => {
    const product = await local.products.get(id);
    if (!product) throw new Error(`missing product ${id}`);
    return product;
  };

  interface Sold {
    id: string;
    at: number;
    customerId: string | null;
    lines: Array<{
      item: Item;
      unit: UnitCode;
      factor: number;
      qty: number;
      unitPrice: number;
    }>;
    touched?: true;
  }
  const sold: Sold[] = [];

  /** Rings a cart up as the counter does; the sale's command, or null when nothing is in stock. */
  async function ringUp(
    wants: Want[],
    time: number,
    opts: {
      customer?: (typeof customers)[number] | null;
      onCredit?: boolean;
      exchangeOf?: string;
      method?: "cash";
    } = {},
  ): Promise<{ sale: Sold; call: CommandCall } | null> {
    const ymd = dayKey(time);
    const ids = [...new Set(wants.map((w) => w.item.id))];
    const productsById = new Map(
      (await local.products.bulkGet(ids)).flatMap((p) =>
        p ? [[p.id, p]] : [],
      ),
    );
    const batchesByProduct = new Map<string, Batch[]>(
      ids.map((id) => [id, []]),
    );
    for (const b of await local.batches.where("productId").anyOf(ids).toArray())
      batchesByProduct.get(b.productId)?.push(b);
    const allocate = (list: Want[]) =>
      allocateCart(
        list.map(
          (w): AllocLine => ({
            productId: w.item.id,
            qty: milli(w.qty),
            factor: w.factor,
          }),
        ),
        { productsById, batchesByProduct, today: ymd, roleCanOverdraw: false },
      );
    // What is not there in full: fewer strips, or none.
    const got: Want[] = [];
    for (const w of wants)
      for (const qty of [w.qty, 1]) {
        const smaller =
          qty === w.qty
            ? w
            : w.unit === "box" && w.item.strip
              ? { ...w, unit: "strip" as const, factor: w.item.strip, qty }
              : { ...w, qty };
        const [a] = allocate([smaller]);
        const enough = a
          ? !a.blocked && !a.needsManager
          : (productsById.get(w.item.id)?.stock ?? 0) >=
            milli(smaller.qty * smaller.factor);
        if (enough) {
          got.push(smaller);
          break;
        }
      }
    if (got.length === 0) return null;

    const customer = opts.customer ?? null;
    const lines = allocate(got).map((a, i) => {
      const { item, unit, factor, qty } = got[i];
      const product = productsById.get(item.id) as Product;
      const byId = new Map(
        (batchesByProduct.get(item.id) ?? []).map((b) => [b.id, b]),
      );
      const listPrice = a ? a.unitPrice : product.sellingPrice;
      const clearance = a ? lineClearanceBp(a.batches, byId, ymd) : 0;
      const { bp } = lineDefaultBp(
        policy,
        { maxDiscountBp: product.maxDiscountBp, companyId: item.companyId },
        customer?.discountBp,
      );
      const share = Math.max(bp, clearance);
      return {
        productId: item.id,
        productName: item.name,
        productNameBn: "",
        unit,
        factor,
        qty: milli(qty),
        listPrice,
        unitPrice: listPrice,
        unitCost: Math.round(product.purchasePrice * factor),
        discount: clearanceDiscount({ listPrice, qty: milli(qty) }, share),
        ...(a ? { priceRef: a.priceRef, batches: a.batches } : {}),
        ...(clearance > bp ? { clearanceBp: clearance } : {}),
      };
    });
    const before = computeTotals(lines, 0, 0).total;
    // Now and then a few taka off a big bill.
    const discount =
      !opts.exchangeOf && before >= taka(900) && chance(0.12)
        ? pick([taka(5), taka(10), taka(20)])
        : 0;
    const rounding = roundingFor(lines, discount, 100, true, "nearestCapped");
    const { total } = computeTotals(
      lines,
      discount,
      Number.MAX_SAFE_INTEGER,
      0,
      rounding,
    );
    const method = opts.onCredit
      ? "cash"
      : (opts.method ??
        weighted(
          ["cash", "bkash", "nagad", "card"] as const,
          (m) => ({ cash: 68, bkash: 18, nagad: 8, card: 6 })[m],
        ));
    // Cash is often a bigger note, with change given.
    const note = pick([taka(100), taka(500), taka(500), taka(1000)]);
    const tendered = opts.onCredit
      ? wholeTaka(total * pick([0, 0, 0.3, 0.5]))
      : method === "cash" && !opts.exchangeOf && chance(0.45)
        ? Math.ceil(total / note) * note
        : total;

    const kinds = new Set(got.map((w) => w.item.rx));
    const rx =
      kinds.has("psychotropic") || (kinds.has("antibiotic") && chance(0.4))
        ? prescription(ymd, customer)
        : undefined;
    const id = newId();
    return {
      sale: {
        id,
        at: time,
        customerId: customer?.id ?? null,
        lines: got.map((w, i) => ({ ...w, unitPrice: lines[i].unitPrice })),
      },
      call: {
        type: "sale.create",
        input: {
          id,
          customerId: customer?.id ?? null,
          customerName: customer?.name ?? "",
          lines,
          discount,
          rounding,
          tendered,
          paymentMethod: method,
          ...(opts.exchangeOf ? { exchangeOf: opts.exchangeOf } : {}),
          ...(rx ? { rx } : {}),
        },
      },
    };
  }

  function prescription(ymd: string, customer: { name: string } | null) {
    const doctor = pick(DOCTORS);
    return {
      patient: {
        name: customer?.name ?? pick(customers).name,
        age: between(6, 74),
      },
      doctor,
      rxDate: addDays(ymd, -between(0, 3)),
    };
  }

  /** Who has been in today: nobody comes back within the hour. */
  let visitors = { day: "", ids: new Set<string>() };
  async function sellTo(time: number) {
    if (visitors.day !== dayKey(time))
      visitors = { day: dayKey(time), ids: new Set() };
    const known = (c: (typeof customers)[number]) =>
      !visitors.ids.has(c.id) &&
      (joined[customers.indexOf(c)] === 0 ||
        dayStart(DAYS - 1 - joined[customers.indexOf(c)]) + 9 * HOUR < time);
    const trusted = customers.filter((c) => c.credit && known(c));
    const onCredit = chance(0.07) && trusted.length > 0;
    const customer = onCredit
      ? pick(trusted)
      : chance(0.24)
        ? weighted(customers.filter(known), (c) => (c.discountBp ? 5 : 1))
        : null;
    if (customer) visitors.ids.add(customer.id);
    const wants: Want[] = [];
    for (let n = basketSize(rand); n > 0; n--) {
      const item = weighted(items, (i) => i.weight);
      if (!wants.some((w) => w.item === item)) wants.push(wantOf(item, rand));
    }
    const rung = await ringUp(wants, time, { customer, onCredit });
    if (!rung) return;
    const hour = new RealDate(time + 6 * HOUR).getUTCHours();
    const shift = hour < 15 ? morning : evening;
    const actor = weighted([shift, manager, owner], (c) =>
      c === shift ? 80 : c === manager ? 13 : 7,
    );
    await runAll(actor, time, [rung.call]);
    sold.push(rung.sale);
  }

  /** Now and then a customer pays something off. */
  async function collectDue(time: number) {
    const owing = (await local.customers.toArray()).filter(
      (c) => c.balance >= taka(50),
    );
    if (owing.length === 0) return;
    const c = weighted(owing, (x) => x.balance);
    await run(chance(0.3) ? manager : evening, time, "payment.collect", {
      id: newId(),
      partyId: c.id,
      amount: Math.min(
        c.balance,
        Math.max(
          taka(50),
          Math.round((c.balance * pick([0.4, 0.6, 1])) / 5000) * 5000,
        ),
      ),
      method: pick(["cash", "cash", "bkash"] as const),
      note: "",
    });
  }

  // -------------------------------------------------------------------------------------------
  // Buying

  const toPay: Array<{ supplier: number; due: string; amount: number }> = [];
  /** Prices went up once in the two months on these (a new MRP on the new batches). */
  const dearer = new Set(
    meds
      .filter((m) => !m.item.story && !m.item.runsLow && m.item.weight > 8)
      .filter((_, i) => i % 14 === 3)
      .map((m) => m.item),
  );

  /** One supplier brings what is running down (false: nothing was needed from them). */
  async function buy(index: number, time: number, ago: number) {
    const s = SUPPLIERS[index];
    const ymd = dayKey(time);
    const lines: Array<{
      qty: number;
      unitCost: number;
      discount: number;
      freeQty: number;
      factor: number;
      [key: string]: unknown;
    }> = [];
    for (const item of items.filter((i) => i.supplier === index)) {
      const product = await productOf(item.id);
      let stock = product.stock / 1000;
      if (item.story) {
        // The old batch is nearly past it: count only what will really sell.
        const old = addDays(today, item.story.days);
        for (const b of await batchesOf(item.id))
          if (b.expiry <= old && daysLeft(b.expiry, ymd) < 10)
            stock -= b.qty / 1000;
      }
      const perStrip = stripOf(item);
      if (item.runsLow && ago < 24) {
        // The company is short of it: only a few strips come, and none at the end.
        const need = Math.floor((item.daily * (ago - 2) - stock) / perStrip);
        if (ago < 3 || need < 1) continue;
        lines.push(
          purchaseLine(
            item,
            ymd,
            item.strip ? "strip" : item.unit,
            perStrip,
            need,
            0,
          ),
        );
        continue;
      }
      if (stock > item.daily * 11) continue;
      const want = Math.max(perStrip, item.daily * between(17, 23) - stock);
      if (item.goods) {
        const dozen =
          item.goods.sell < 25 ? 50 : item.goods.sell < 200 ? 12 : 3;
        lines.push(
          purchaseLine(
            item,
            ymd,
            item.unit,
            1,
            Math.ceil(want / dozen) * dozen,
            0,
          ),
        );
        continue;
      }
      const box = item.box || (item.strip ? item.strip * 10 : 10);
      const boxes = Math.ceil(want / box);
      const strips = (boxes * box) / perStrip;
      // Bonus goods on a good order: 20 strips + 1, 10 bottles + 1.
      const bonus =
        chance(0.22) && strips >= 10 ? Math.max(1, Math.floor(strips / 20)) : 0;
      if (item.box && bonus === 0)
        lines.push(purchaseLine(item, ymd, "box", item.box, boxes, 0));
      else
        lines.push(
          purchaseLine(
            item,
            ymd,
            item.strip ? "strip" : item.unit,
            perStrip,
            strips,
            bonus,
          ),
        );
    }
    if (lines.length === 0) return false;

    const extraCost =
      s.goods || chance(0.15) ? taka(pick([80, 120, 150, 200])) : 0;
    const { total } = purchaseTotals(lines, 0, 0, extraCost);
    const paid = chance(0.35)
      ? total
      : chance(0.55)
        ? wholeTaka((total * pick([0.3, 0.4, 0.5])) / 100) * 100
        : 0;
    const dueDate = dueDateAfter(ymd, s.creditDays);
    await run(chance(0.7) ? manager : owner, time, "purchase.create", {
      id: newId(),
      supplierId: supplierIds[index],
      supplierName: s.name,
      invoiceRef: `INV-${between(10_000, 99_999)}`,
      date: ymd,
      lines,
      discount: 0,
      ...(extraCost ? { extraCost, notes: "ভ্যান ভাড়া চালানে যোগ" } : {}),
      paid,
      paymentMethod:
        paid === 0 ? "cash" : pick(["cash", "bank", "bank"] as const),
      ...(paid < total ? { dueDate } : {}),
      updateCosts: true,
    });
    if (paid < total)
      toPay.push({ supplier: index, due: dueDate, amount: total - paid });
    return true;
  }

  function purchaseLine(
    item: Item,
    ymd: string,
    unit: UnitCode,
    factor: number,
    qty: number,
    freeQty: number,
  ) {
    const s = SUPPLIERS[item.supplier];
    if (dearer.has(item) && daysLeft(today, ymd) < 26) {
      dearer.delete(item);
      item.mrp = Math.round((item.mrp * 1.08) / 100) * 100;
      item.lastLot = undefined;
    }
    // The invoice's price in the supplier's own way: TP, TP + VAT, or MRP less a commission.
    const cost = costOf(item, factor);
    const unitCost =
      s.tpMode === "tpVat"
        ? tpUnitCost(
            "tpVat",
            (cost * 10_000) / (10_000 + (s.vatBp ?? 0)),
            s.vatBp,
          )
        : s.tpMode === "mrpLess" && item.med
          ? tpUnitCost(
              "mrpLess",
              levelPrice(item.mrp, item.mrpPer, factor),
              s.commissionBp,
            )
          : cost;
    let batch = {};
    if (item.med) {
      const lot =
        item.lastLot && chance(0.2)
          ? item.lastLot
          : { ...newLot(item, ymd, 330, 900), mrp: item.mrp };
      item.lastLot = lot;
      batch = { ...lot, mrpPer: item.mrpPer };
    }
    return {
      productId: item.id,
      productName: item.name,
      unit,
      factor,
      qty: milli(qty),
      freeQty: milli(freeQty),
      unitCost: Math.max(1, unitCost),
      discount: 0,
      ...batch,
    };
  }

  /** What falls due today (a few are left to run over). */
  async function payDues(ymd: string, time: number) {
    for (const p of toPay.filter((x) => x.due === ymd)) {
      if (daysLeft(today, ymd) < 12 && chance(0.3)) continue;
      const supplier = await local.suppliers.get(supplierIds[p.supplier]);
      const amount = Math.min(supplier?.balance ?? 0, p.amount);
      if (amount < 100) continue;
      time += 4 * MINUTE;
      await run(owner, time, "payment.pay", {
        id: newId(),
        partyId: supplierIds[p.supplier],
        amount,
        method: pick(["bank", "bank", "cash", "bkash"] as const),
        note: "",
      });
    }
  }

  // -------------------------------------------------------------------------------------------
  // The stories: things that happen once

  interface Event {
    time: number;
    run: () => Promise<unknown>;
  }
  const events: Event[] = [];
  const on = (
    ago: number,
    hour: number,
    work: (time: number) => Promise<unknown>,
  ) => {
    if (ago < 0 || ago >= DAYS) throw new Error(`no day ${ago} in the history`);
    const time = dayStart(ago) + Math.round(hour * HOUR);
    events.push({ time, run: () => work(time) });
  };

  const storyBatch = async (item: Item) => {
    const expiry = addDays(today, (item.story as ExpiryStory).days);
    const batch = (await batchesOf(item.id)).find(
      (b) => b.expiry === expiry && b.status === "active",
    );
    if (!batch) throw new Error(`no old batch of ${item.name}`);
    return batch;
  };
  const writeOff = (
    item: Item,
    batchId: string,
    qty: number,
    reason: string,
    note: string,
    time: number,
  ) => {
    const id = newId();
    return run(manager, time, "stock.adjust", {
      id,
      movementId: `${id}:m0`,
      productId: item.id,
      type: "damage",
      qtyDelta: -qty,
      batchId,
      reason,
      note,
    });
  };

  for (const item of items) {
    const story = item.story;
    if (!story) continue;
    if (story.fate === "setAside")
      on(-story.days - 1, 9.4, async (time) => {
        const b = await storyBatch(item);
        if (b.qty <= 0) return;
        const twin = quarantineBatchId(storeId, item.id, b.id);
        await run(manager, time, "batch.transfer", {
          id: newId(),
          productId: item.id,
          fromBatchId: b.id,
          toBatchId: twin,
          newBatch: {
            batchId: twin,
            batchNo: b.batchNo,
            expiry: b.expiry,
            mfgDate: b.mfgDate ?? null,
            ...(b.mrp ? { mrp: b.mrp, mrpPer: b.mrpPer ?? 1 } : {}),
            quarantineOf: b.id,
            status: "quarantined",
          },
          qty: b.qty,
          reason: "expired",
          note: "মেয়াদ শেষ, আলাদা রাখা হলো",
        });
      });
    if (story.fate === "writeOff")
      on(-story.days - 2, 9.6, async (time) => {
        const b = await storyBatch(item);
        if (b.qty > 0)
          await writeOff(
            item,
            b.id,
            b.qty,
            "expired",
            "মেয়াদ শেষ, নষ্ট করা হলো",
            time,
          );
      });
    if (story.fate === "clearance")
      on(12, 10.2, async (time) => {
        const b = await storyBatch(item);
        await run(manager, time, "batch.update", {
          batchId: b.id,
          productId: item.id,
          changes: { clearance: { bp: 1500, until: addDays(b.expiry, -5) } },
          reason: "মেয়াদ কাছাকাছি",
        });
      });
  }

  /** Sends the near and past expiry batches of these medicines back to the company. */
  const companyReturn = async (
    fate: ExpiryStory["fate"],
    returnId: string,
    slipNo: string,
    time: number,
  ) => {
    const lines = [];
    const back = items.filter((i) => i.story?.fate === fate);
    for (const item of back) {
      const b = await storyBatch(item);
      if (b.qty <= 0) continue;
      const expired = b.expiry < dayKey(time);
      const perStrip = stripOf(item) * 1000;
      const strips = Math.floor(b.qty / perStrip);
      const loose = b.qty - strips * perStrip;
      // The company takes whole strips; an opened one is thrown away.
      if (loose > 0 && expired)
        await writeOff(
          item,
          b.id,
          loose,
          "expired",
          "খোলা পাতা",
          time - 5 * MINUTE,
        );
      if (strips === 0) continue;
      const product = await productOf(item.id);
      lines.push({
        itemIndex: lines.length,
        productId: item.id,
        productName: item.name,
        unit: item.strip ? "strip" : item.unit,
        qty: milli(strips),
        factor: stripOf(item),
        qtyBase: strips * perStrip,
        unitCost: Math.round(avgCost(b, product.purchasePrice) * stripOf(item)),
        batchId: b.id,
        reason: expired ? "expired" : "near_expiry",
      });
    }
    if (lines.length === 0) throw new Error(`nothing to return (${fate})`);
    const company = back[0].med?.company as CompanyCode;
    await run(manager, time, "purchaseReturn.create", {
      id: returnId,
      supplierId: supplierIds[back[0].supplier],
      lines,
      settlement: "later",
      repName: SUPPLIERS[back[0].supplier].contactPerson,
      slipNo,
      companyId: companyIds.get(company) ?? null,
      companyName: COMPANIES[company],
      notes: "মেয়াদোত্তীর্ণ ও মেয়াদ কাছাকাছি মাল ফেরত",
    });
  };
  const returnA = newId();
  on(21, 12.3, (time) => companyReturn("returnA", returnA, "SQ-ER-0117", time));
  on(8, 13.1, async (time) => {
    const ret = await local.returns.get(returnA);
    const total = ret?.total ?? 0;
    await run(manager, time, "purchaseReturn.settle", {
      id: newId(),
      returnId: returnA,
      credited: wholeTaka(total * 0.6),
      cashBack: 0,
      writeOff: 0,
      method: "cash",
      notes: "আংশিক সমন্বয়, বাকিটা পরের মাসে",
    });
  });
  on(3, 12.6, (time) => companyReturn("returnB", newId(), "INC-R-0342", time));

  // Broken and damp goods.
  for (const [ago, brand, qty, note] of [
    [37, "Adovas", 1, "বোতল ভেঙে গেছে"],
    [16, "Entacyd Plus", 2, "বোতল ভেঙে গেছে"],
    [6, "Calbo-D", 1, "পাতা ভিজে গেছে"],
  ] as const)
    on(ago, 16.2, async (time) => {
      const item = items.find((i) => i.med?.brand === brand) as Item;
      const b = (await batchesOf(item.id)).find(
        (x) => x.status === "active" && x.qty >= milli(qty * stripOf(item)),
      );
      if (b)
        await writeOff(
          item,
          b.id,
          milli(qty * stripOf(item)),
          "damaged",
          note,
          time,
        );
    });

  // A few mistakes and returns, like any two months.
  const recentSale = (time: number, ok: (s: Sold) => boolean) => {
    const from = sold.filter(
      (s) => !s.touched && s.at > time - 3 * DAY && s.at < time - HOUR && ok(s),
    );
    const s = from.length > 0 ? pick(from) : null;
    if (s) s.touched = true;
    return s;
  };
  for (const ago of [47, 29, 13, 5])
    on(ago, 20.6, async (time) => {
      const s = recentSale(time, (x) => x.lines.length <= 2 && !x.customerId);
      if (s)
        await run(manager, time, "sale.void", {
          saleId: s.id,
          reason: pick([
            "ভুল ওষুধ দেওয়া হয়েছিল",
            "ক্রেতা নেননি",
            "দুইবার এন্ট্রি হয়েছে",
          ]),
        });
    });
  const whole = (s: Sold) =>
    s.lines[0].factor > 1 && s.lines[0].item.rx !== "psychotropic";
  const returnLine = (s: Sold, restock: boolean) => {
    const { item, unit, factor, unitPrice } = s.lines[0];
    return {
      itemIndex: 0,
      productId: item.id,
      productName: item.name,
      unit,
      factor,
      qty: 1000,
      qtyBase: factor * 1000,
      unitPrice,
      restock,
      ...(restock ? {} : { discardReason: "blister_opened" }),
    };
  };
  for (const [n, ago] of [55, 49, 42, 36, 31, 24, 18, 14, 9, 4, 1].entries())
    on(ago, 18.4 + (n % 4) * 0.7, async (time) => {
      const s = recentSale(time, whole);
      if (!s) return;
      const restock = n % 4 !== 2;
      await run(manager, time, "saleReturn.create", {
        id: newId(),
        saleId: s.id,
        lines: [returnLine(s, restock)],
        settlement: "cash",
        restock,
        notes: pick([
          "ডাক্তার ওষুধ বদলে দিয়েছেন",
          "বেশি নেওয়া হয়েছিল",
          "রোগীর আর লাগছে না",
        ]),
      });
    });
  // An exchange: one strip back, something else taken.
  on(2, 19.2, async (time) => {
    const s = recentSale(time, whole);
    if (!s) throw new Error("no sale to exchange");
    const returnId = newId();
    const other = items.find((i) => i.med?.brand === "Rosuva") as Item;
    const rung = await ringUp(
      [{ item: other, unit: "strip", factor: other.strip, qty: 2 }],
      time,
      { exchangeOf: returnId, method: "cash" },
    );
    if (!rung) throw new Error("nothing to exchange for");
    await runAll(manager, time, [
      {
        type: "saleReturn.create",
        input: {
          id: returnId,
          saleId: s.id,
          exchangeSaleId: rung.sale.id,
          lines: [returnLine(s, true)],
          settlement: "cash",
          restock: true,
          notes: "বদল",
        },
      },
      rung.call,
    ]);
    rung.sale.touched = true;
    sold.push(rung.sale);
  });

  // The short list.
  for (const [i, row] of SHORT_LIST.entries()) {
    const id = newId();
    const write = async (time: number) => {
      const own = row.brand
        ? items.find((x) => x.med?.brand === row.brand)
        : undefined;
      const other = row.catalogBrand
        ? catalog.byBrand(row.catalogBrand)
        : undefined;
      const customer =
        row.customer === undefined ? undefined : customers[row.customer];
      await run(evening, time, "shortList.add", {
        id,
        productId: own?.id ?? null,
        catalogId: other?._id ?? null,
        name:
          own?.name ??
          (other
            ? medicineName({
                brand: other.brand,
                strength: other.strength,
                formAbbr: medFormById(other.formId)?.abbr ?? "",
              })
            : (row.text ?? row.catalogBrand)),
        qtyText: row.qtyText,
        customerId: customer?.id ?? null,
        customerPhone: customer?.phone ?? "",
        advance: taka(row.advance ?? 0),
        paymentMethod: "cash",
        companyId: own?.companyId ?? other?.companyId ?? null,
        note: row.note ?? "",
      });
    };
    if (row.daysAgo === 0) {
      // Early today, whatever the time is now.
      const time = Math.max(
        dayStart(0) + i * MINUTE,
        nowLimit - (30 - i * 3) * MINUTE,
      );
      events.push({ time, run: () => write(time) });
    } else on(row.daysAgo, 17.1 + i * 0.3, write);
    if (row.status)
      on(row.daysAgo - 1, 10.7 + i * 0.1, async (time) => {
        const now = await local.shortList.get(id);
        if (now && now.status !== row.status && now.status !== "done")
          await run(manager, time, "shortList.update", {
            id,
            changes: { status: row.status },
          });
      });
  }

  // The stock count of one shelf, after closing: a strip missing here, a few tablets over there.
  on(2, 23.2, async (time) => {
    await sync(time);
    const shelf = meds.filter((m) => m.item.med?.shelf === "A-3");
    const lines = [];
    for (const { item } of shelf)
      for (const b of await batchesOf(item.id)) {
        if (b.status !== "active" || b.qty <= 0) continue;
        const n: number = lines.length;
        const off = n === 3 ? -stripOf(item) : n === 9 ? 2 : n === 14 ? -4 : 0;
        lines.push({
          productId: item.id,
          productName: item.name,
          batchId: b.id,
          expected: b.qty,
          counted: Math.max(0, b.qty + off * 1000),
        });
      }
    await run(manager, time, "stock.count", {
      id: newId(),
      asOfSyncSeq: (await getMeta(local, "cursor")) ?? 0,
      lines,
      scope: "তাক A-3",
      note: "মাসিক গণনা",
    });
  });

  // -------------------------------------------------------------------------------------------
  // The two months, day by day

  const isFriday = (start: number) =>
    new RealDate(start + 12 * HOUR).getUTCDay() === 5;
  /** Hours since midnight now, for what must already have happened today. */
  const nowHour = (nowLimit - dayStart(0)) / HOUR;
  for (let ago = DAYS - 1; ago >= 0; ago--) {
    const start = dayStart(ago);
    const ymd = dayKey(start + HOUR);
    const friday = isFriday(start);
    const day: Event[] = events.filter(
      (e) => e.time >= start && e.time < start + DAY,
    );
    const add = (hour: number, work: (time: number) => Promise<unknown>) => {
      const time = start + Math.round(hour * HOUR);
      day.push({ time, run: () => work(time) });
    };

    let times = Array.from({ length: billsOf(friday, rand) }, () => {
      const [hour] = weighted(HOURS, (h) => (friday ? h[2] : h[1]));
      return start + Math.floor((hour + rand()) * HOUR);
    }).sort((a, b) => a - b);
    if (ago === 0) {
      times = times.filter((t) => t < nowLimit);
      // Run in the morning: a few customers since opening (or in the night), so today is not empty.
      const from =
        nowHour > 8.5 ? start + 8 * HOUR : Math.max(start, nowLimit - 4 * HOUR);
      while (times.length < 8 && nowLimit - start > 10 * MINUTE)
        times.push(Math.floor(from + rand() * (nowLimit - from)));
    }
    for (const time of times) day.push({ time, run: () => sellTo(time) });
    for (let n = between(0, 2); n > 0; n--) add(10 + rand() * 11, collectDue);

    add(7.9, (time) =>
      run(manager, time, "drawer.set", {
        id: newId(),
        day: ymd,
        amount: taka(between(4, 8) * 500),
        note: "",
        byName: STAFF[0].name,
      }),
    );
    for (const [i] of customers.entries())
      if (joined[i] === DAYS - 1 - ago && joined[i] > 0)
        add(9, (time) => addCustomer(i, time));
    if (ago === 0 && nowHour > 8.5)
      // One delivery has always come by now, even on a Friday: the dashboard shows it.
      add(Math.min(11.2, nowHour - 0.4), async (time) => {
        for (const i of SUPPLIERS.keys())
          if (await buy((i + 5) % SUPPLIERS.length, time, ago)) return;
      });
    else if (!friday)
      for (const i of SUPPLIERS.keys())
        if ((ago + i) % 5 === 0)
          add(11 + i * 0.35 + rand() * 0.2, (time) => buy(i, time, ago));
    add(15.2, (time) => payDues(ymd, time));

    const expense = (
      hour: number,
      by: LocalContext,
      e: { category: string; amount: number; description: string },
    ) =>
      add(hour, (time) =>
        run(by, time, "expense.create", {
          id: newId(),
          category: e.category,
          amount: taka(e.amount),
          description: e.description,
          date: ymd,
          method: e.category === "rent" ? "bank" : "cash",
        }),
      );
    for (const [i, e] of MONTHLY_EXPENSES.entries())
      if (e.day === Number(ymd.slice(8))) expense(14 + i * 0.05, owner, e);
    expense(ago === 0 && nowHour > 8.5 ? 8.3 : 17.3, manager, {
      category: "food",
      amount: between(9, 20) * 10,
      description: "চা-নাস্তা",
    });
    if (ago % 6 === 2)
      expense(12.9, manager, {
        category: "transport",
        amount: between(6, 20) * 10,
        description: "রিকশা ও ভ্যান ভাড়া",
      });

    day.sort((a, b) => a.time - b.time);
    for (const e of day) if (e.time < nowLimit) await e.run();
    // Nobody else writes to this shop, so a download now and then is enough.
    await sync(start + DAY - 10 * MINUTE, ago % 7 !== 0);
    if (ago % 10 === 0) console.log(`  ${ago} day(s) to go`);
  }

  await summary(db, storeId, itemById, today, unlinked);
  console.log(
    `\nDone in ${Math.round((RealDate.now() - started) / 1000)} s. Sign in as ${[OWNER, ...STAFF].map((p) => p.username).join(", ")}; the passwords are in scripts/seed/pharmacy-catalog.ts (or SEED_PHARMACY_PASSWORD).`,
  );
}

// ---------------------------------------------------------------------------------------------

/** The key figures, read back from the server's records. */
async function summary(
  db: Db,
  storeId: string,
  itemById: Map<string, Item>,
  today: string,
  unlinked: string[],
) {
  const all = (name: string) => db.collection(name).find({ storeId }).toArray();
  const [sales, purchases, batches, products, customers, suppliers] =
    await Promise.all([
      all("sales"),
      all("purchases"),
      all("batches"),
      all("products"),
      all("customers"),
      all("suppliers"),
    ]);
  const tk = (poisha: number) =>
    `৳${Math.round(poisha / 100).toLocaleString("en-IN")}`;
  const live = sales.filter((s) => s.status !== "voided");
  const byDay = new Map<string, { bills: number; total: number }>();
  let revenue = 0;
  let cost = 0;
  for (const s of live) {
    const day = dayKey(s.createdAt);
    const d = byDay.get(day) ?? { bills: 0, total: 0 };
    d.bills += 1;
    d.total += s.total;
    byDay.set(day, d);
    revenue += s.total;
    for (const l of s.lines ?? s.items ?? [])
      cost += Math.round((l.unitCost * l.qty) / 1000);
  }
  const full = [...byDay].filter(([d]) => d !== today).map(([, v]) => v);
  const range = (list: number[]) => [Math.min(...list), Math.max(...list)];
  const [minBills, maxBills] = range(full.map((d) => d.bills));
  const [minTotal, maxTotal] = range(full.map((d) => d.total));
  const bucket = (from: number, to: number) =>
    batches.filter((b) => {
      const left = daysLeft(b.expiry, today);
      return b.qty > 0 && b.status === "active" && left >= from && left <= to;
    }).length;
  const flags = new Map<string, number>();
  for (const f of [...sales, ...purchases].flatMap((d) => d.flags ?? []))
    flags.set(f, (flags.get(f) ?? 0) + 1);
  const owed = (list: Array<Record<string, unknown>>) =>
    list.reduce((n, p) => n + Math.max(0, Number(p.balance)), 0);
  const stockCost = products.reduce(
    (n, p) => n + (p.stock / 1000) * p.purchasePrice,
    0,
  );
  const low = products.filter((p) => p.stock <= p.lowStockThreshold);
  const now = byDay.get(today) ?? { bills: 0, total: 0 };
  for (const line of [
    "",
    `Medicines and goods: ${products.length} (batches ${batches.length})${unlinked.length ? `, not in the catalog: ${unlinked.length}` : ""}`,
    `Sales: ${live.length}, ${minBills}–${maxBills} a day, ${tk(minTotal)}–${tk(maxTotal)} a day (average ${tk(full.reduce((n, d) => n + d.total, 0) / full.length)})`,
    `Today so far: ${now.bills} sales, ${tk(now.total)}`,
    `Margin: ${((1 - cost / revenue) * 100).toFixed(1)}%`,
    `Purchases: ${purchases.length}, ${tk(purchases.reduce((n, p) => n + p.total, 0))}`,
    `Stock at cost: ${tk(stockCost)}; low or out: ${low.length} (${low.map((p) => itemById.get(String(p._id))?.name).join(", ")})`,
    `Customers owe ${tk(owed(customers))} (${customers.filter((c) => c.balance > 0).length} of ${customers.length}); owed to suppliers ${tk(owed(suppliers))}`,
    `Batches near expiry: ${bucket(0, 30)} within 30 days, ${bucket(31, 60)} in 31–60, ${bucket(61, 90)} in 61–90; set aside ${batches.filter((b) => b.status === "quarantined" && b.qty > 0).length}`,
    `Batches below zero: ${batches.filter((b) => b.qty < 0).length}`,
    `Flags: ${[...flags].map(([f, n]) => `${f} ${n}`).join(", ") || "none"}`,
  ])
    console.log(line);
}

/** Deletes the demo pharmacy: only a shop this script made and marked. */
async function wipeDemoStore(db: Db, storeId: string) {
  const store = await db
    .collection("stores")
    .findOne({ _id: storeId, demoSeed: DEMO_MARK } as never);
  if (!store)
    throw new Error(
      `The user ${OWNER.username} belongs to a shop this script did not make: nothing was deleted.`,
    );
  const users = await db.collection("user").find({ storeId }).toArray();
  const byUserId = {
    userId: {
      $in: [...users.map((u) => String(u._id)), ...users.map((u) => u._id)],
    },
  } as never;
  await db.collection("account").deleteMany(byUserId);
  await db.collection("session").deleteMany(byUserId);
  // Everything with this shop's id, in whichever collection a feature keeps it.
  for (const { name } of await db.listCollections().toArray())
    if (!name.startsWith("system.") && name !== "platformAudit")
      await db.collection(name).deleteMany({ storeId });
  await db.collection("stores").deleteOne({ _id: storeId } as never);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
