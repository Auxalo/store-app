import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  asksOf,
  type Build,
  isPharmacyModule,
  isPharmacyPage,
  type LazyTarget,
  pharmacySplit,
  readLazyTargets,
  sourceExports,
} from "../pharmacy-split";

/** A script as Turbopack writes it: `parts` are its modules, "id,function" each. */
const script = (...parts: string[]) =>
  `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,${parts.join(",")}]);`;
const chunk = (name: string) => `static/chunks/${name}`;
/** The loader of lazy module `target`, whose files are `files`. */
const loader = (id: number, target: number, ...files: string[]) =>
  `${id},e=>{e.v(t=>Promise.all([${files.map((f) => `"${chunk(f)}"`).join(",")}].map(t=>e.l(t))).then(()=>t(${target})))}`;
const resolved = (id: number, target: number) =>
  `${id},e=>{e.v(e=>Promise.resolve().then(()=>e(${target})))}`;
/** What `next/dynamic` asks for: a module that passes the real one on. */
const wrapper = (id: number, real: number) =>
  `${id},function(e){e.n(e.i(${real}))}`;
const module = (id: number, name: string) =>
  `${id},e=>{"use strict";var t=e.i(1);e.s(["${name}",0,function(){return t}])}`;

const target = (file: string, ...names: string[]): LazyTarget => ({
  file,
  exports: new Set(names),
});

const targets = [
  target("features/pharmacy/ui/expiry-screen.tsx", "ExpiryScreen"),
  target("features/pharmacy/ui/pos-catalog.tsx", "CatalogResults"),
  target("features/pharmacy/catalog/sync.ts", "scheduleCatalogSync"),
  target("features/pharmacy/catalog/db.ts", "deleteCatalogDb"),
  target("components/labels/label-print-dialog.tsx", "LabelPrintDialog"),
];

/** A small app: /pos (with lazy modules of both kinds) and /pharmacy/expiry. */
const build = (): Build => ({
  chunks: new Map([
    [chunk("main.js"), script(module(1, "Shell"))],
    [
      chunk("pos.js"),
      script(
        module(10, "PosScreen"),
        loader(11, 20, "pos-catalog.js", "med-shared.js"),
        loader(12, 30, "labels.js", "both.js"),
        loader(13, 40, "sync.js"),
        loader(14, 50, "db.js"),
        resolved(15, 1),
      ),
    ],
    [
      chunk("pos-catalog.js"),
      script(wrapper(20, 21), module(21, "CatalogResults")),
    ],
    [chunk("med-shared.js"), script(module(22, "MedicineRow"))],
    [
      chunk("labels.js"),
      script(wrapper(30, 31), module(31, "LabelPrintDialog")),
    ],
    [chunk("both.js"), script(module(32, "Barcode"))],
    [chunk("sync.js"), script(module(40, "scheduleCatalogSync"))],
    [chunk("db.js"), script(module(50, "deleteCatalogDb"))],
    [
      chunk("expiry-page.js"),
      script(loader(60, 61, "expiry.js", "both.js", "expiry.css")),
    ],
    [
      chunk("expiry.js"),
      script(
        wrapper(61, 62),
        // Two modules joined in one function: each says its own names.
        `62,63,e=>{let a=1;e.s(["helper",0,a],63);e.s(["ExpiryScreen",0,()=>a],62)}`,
        loader(64, 65, "expiry-print.js"),
      ),
    ],
    [chunk("expiry-print.js"), script(module(65, "printExpiry"))],
    [chunk("expiry.css"), ""],
    [chunk("nobody.js"), script(module(99, "Nobody"))],
  ]),
  pages: [
    {
      dir: "(app)/pos",
      files: [chunk("main.js"), chunk("pos.js")],
      loadables: {
        20: [chunk("pos-catalog.js"), chunk("med-shared.js")],
        30: [chunk("labels.js"), chunk("both.js")],
      },
    },
    {
      dir: "(app)/pharmacy/expiry",
      files: [chunk("main.js"), chunk("expiry-page.js")],
      loadables: { 61: [chunk("expiry.js"), chunk("both.js")] },
    },
  ],
});

describe("which built files only pharmacies use", () => {
  it("takes the pharmacy's pages and lazy modules, less whatever anything else uses", () => {
    const { core, pharmacy, unknown } = pharmacySplit(build(), targets);
    expect(pharmacy.sort()).toEqual(
      [
        "expiry-page.js",
        "expiry-print.js",
        "expiry.css",
        "expiry.js",
        "med-shared.js",
        "pos-catalog.js",
        "sync.js",
      ].map(chunk),
    );
    // Shared with a core module, used by "Clear all data" in every shop, or claimed by nobody.
    for (const file of ["both.js", "labels.js", "db.js", "nobody.js"])
      expect(core, file).toContain(chunk(file));
    expect(unknown).toEqual([]);
  });

  it("a script asked for in a way it does not know stays with everyone", () => {
    const b = build();
    b.chunks.set(
      chunk("pos.js"),
      `${b.chunks.get(chunk("pos.js"))}self.later="${chunk("expiry.js")}";`,
    );
    const { core } = pharmacySplit(b, targets);
    expect(core).toContain(chunk("expiry.js"));
  });

  it("a lazy module that could be another one's stays with everyone, and so does an unknown one", () => {
    const shared = [
      ...targets,
      target("components/pos/results.tsx", "CatalogResults"),
    ];
    expect(pharmacySplit(build(), shared).core).toContain(
      chunk("pos-catalog.js"),
    );
    // (Renamed exports: the module is not recognised, and is reported.)
    const renamed = targets.map((t) =>
      t.file.endsWith("pos-catalog.tsx") ? target(t.file, "Other") : t,
    );
    const split = pharmacySplit(build(), renamed);
    expect(split.core).toContain(chunk("pos-catalog.js"));
    expect(split.unknown).toEqual(["features/pharmacy/ui/pos-catalog.tsx"]);
  });

  it("fails the build when a page's manifest names a lazy file the scripts did not lead to", () => {
    const b = build();
    // As if a new Next wrote its loaders in a way that is not seen: the bar codes, which a core
    // lazy module needs too, would be left to the pharmacy.
    b.chunks.set(chunk("pos.js"), script(module(10, "PosScreen")));
    expect(() => pharmacySplit(b, targets)).toThrow(
      /core files left out: static\/chunks\/both\.js/,
    );
  });

  it("a file a core page loads is everyone's, whatever else uses it", () => {
    const b = build();
    b.pages[0].files.push(chunk("pos-catalog.js"));
    expect(pharmacySplit(b, targets).core).toContain(chunk("pos-catalog.js"));
  });

  it("reads the loaders of a script", () => {
    expect(
      asksOf(script(loader(1, 2, "a.js", "b.css"), resolved(3, 4))),
    ).toEqual({
      direct: [],
      lazy: [
        { id: "2", files: [chunk("a.js"), chunk("b.css")] },
        { id: "4", files: [] },
      ],
    });
    expect(asksOf(`x("${chunk("a.js")}")`).direct).toEqual([chunk("a.js")]);
  });

  it("knows the pharmacy's pages and modules", () => {
    expect(isPharmacyPage("(app)/pharmacy/expiry")).toBe(true);
    // The stock count is a core address, and the marketing page is not in the app.
    for (const dir of ["(app)/inventory/count", "pharmacy-info", "(app)/pos"])
      expect(isPharmacyPage(dir), dir).toBe(false);
    expect(isPharmacyModule("features/pharmacy/ui/expiry-screen.tsx")).toBe(
      true,
    );
    for (const file of [
      "features/pharmacy/catalog/db.ts",
      "features/pharmacy/catalog/facts.ts",
      "features/pharmacy/ui/counter-recalls.ts",
      "features/pharmacy/ui/counter/batch-ui.tsx",
      "data/ordering.ts",
      "features/pharmacy/core/receipt.ts",
    ])
      expect(isPharmacyModule(file), file).toBe(false);
  });
});

describe("the sources' lazy modules", () => {
  it("finds what the app loads with import(), with the names it exports", () => {
    const found = readLazyTargets(join(process.cwd(), "src"));
    const by = new Map(found.map((t) => [t.file, t.exports]));
    expect(by.get("features/pharmacy/ui/expiry-screen.tsx")).toContain(
      "ExpiryScreen",
    );
    expect(by.get("features/pharmacy/catalog/db.ts")).toContain(
      "deleteCatalogDb",
    );
    expect(by.get("db/local/wipe.ts")).toContain("clearDeviceData");
  });

  it("a pharmacy module exports no name that a core lazy module also has", () => {
    // Otherwise the split cannot tell them apart and keeps both with everyone.
    const found = readLazyTargets(join(process.cwd(), "src"));
    const core = new Set(
      found
        .filter((t) => !isPharmacyModule(t.file))
        .flatMap((t) => [...t.exports]),
    );
    for (const t of found.filter((x) => isPharmacyModule(x.file)))
      expect(
        [...t.exports].filter((name) => core.has(name)),
        t.file,
      ).toEqual([]);
  });

  it("reads export names", () => {
    expect([
      ...sourceExports(
        'export function a() {}\nexport const b = 1;\nexport async function c() {}\nexport { d, e as f, type G } from "./x";\nexport default a;\nconst hidden = 1;',
      ),
    ]).toEqual(["a", "b", "c", "d", "f", "default"]);
  });
});

/**
 * Every place where core code loads a module only pharmacy devices have saved. Each was looked at:
 * it is reached only when the shop IS a pharmacy. A grocery device does not have these files, so one
 * reached in any shop breaks the screen offline: then it belongs in USED_BY_EVERYONE
 * (pharmacy-split.ts) instead of here.
 */
const ONLY_FOR_A_PHARMACY: Record<string, string[]> = {
  "auth/use-auth.tsx": ["features/pharmacy/catalog/sync"],
  "components/customize/business-type-screen.tsx": [
    "features/pharmacy/ui/pharmacy-wizard",
    "features/pharmacy/ui/policy-screen",
  ],
  "components/dashboard/dashboard-screen.tsx": [
    "features/pharmacy/ui/dashboard-cards",
  ],
  "components/parties/parties-screen.tsx": [
    "features/pharmacy/ui/supplier-pharmacy",
  ],
  "components/parties/party-detail-screen.tsx": [
    "features/pharmacy/ui/counter/repeat-bill",
    "features/pharmacy/ui/supplier-pharmacy",
  ],
  "components/pos/cart-panel.tsx": [
    "features/pharmacy/ui/counter/cart-pharmacy",
    "features/pharmacy/ui/counter/short-list-counter",
    "features/pharmacy/ui/line-catalog-rule",
  ],
  "components/pos/pos-screen.tsx": [
    "features/pharmacy/ui/counter/pharmacy-counter",
  ],
  "components/pos/product-picker.tsx": [
    "features/pharmacy/ui/counter/short-list-counter",
    "features/pharmacy/ui/pos-catalog",
    "features/pharmacy/ui/shop-guesses",
  ],
  "components/pos/use-complete-sale.ts": [
    "features/pharmacy/ui/counter/complete-check",
    "features/pharmacy/ui/counter/short-list-counter",
  ],
  "components/products/product-catalog.tsx": [
    "features/pharmacy/ui/catalog-updates",
    "features/pharmacy/ui/medicine-filters",
    "features/pharmacy/ui/shop-guesses",
  ],
  "components/products/product-form-screen.tsx": [
    "features/pharmacy/ui/medicine-form-fields",
  ],
  "components/products/product-view-screen.tsx": [
    "features/pharmacy/ui/medicine-panel",
  ],
  "components/purchases/purchase-form-screen.tsx": [
    "features/pharmacy/ui/purchase-grid",
  ],
  "components/returns/returns-screen.tsx": [
    "features/pharmacy/ui/no-invoice-return",
  ],
  "components/sales/sale-view-screen.tsx": [
    "features/pharmacy/ui/counter/exchange-button",
    "features/pharmacy/ui/counter/repeat-bill",
  ],
};

describe("core code that loads pharmacy modules", () => {
  it("does so only where the shop is a pharmacy", () => {
    const src = join(process.cwd(), "src");
    const found: Record<string, string[]> = {};
    for (const entry of readdirSync(src, { recursive: true })) {
      const file = String(entry).replaceAll("\\", "/");
      if (!/\.tsx?$/.test(file) || /__tests__|\.test\./.test(file)) continue;
      if (isPharmacyModule(file) || file.startsWith("app/(app)/pharmacy/"))
        continue;
      const text = readFileSync(join(src, file), "utf8");
      const loads = [
        ...text.matchAll(/(?<!typeof\s+)\bimport\(\s*"@\/([^"]+)",?\s*\)/g),
      ]
        .map((m) => m[1])
        .filter(
          (name) =>
            isPharmacyModule(`${name}.ts`) && isPharmacyModule(`${name}.tsx`),
        );
      if (loads.length) found[file] = [...new Set(loads)].sort();
    }
    expect(found).toEqual(ONLY_FOR_A_PHARMACY);
  });
});
