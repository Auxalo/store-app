# Pharmacy mode — implementation plan

Date: 2026-12-10 · Status: **Draft for review** · Branch to cut from: `dev` · Product: Trade Hishab / ট্রেড হিসাব

> Before writing code, read the relevant guide in `node_modules/next/dist/docs/` (AGENTS.md). In Next 16, Middleware is called **Proxy**, and `headers()` makes a route dynamic. This plan avoids both on purpose (§3.4).

## TL;DR

1. A store setting `businessType: 'retail' | 'pharmacy'` turns pharmacy mode on. Pharmacy code lives in `src/features/pharmacy/` and its screens are lazy-loaded.
2. Stock is kept in the **base unit** (tablet, capsule, ampoule, bottle). Each sale or purchase line has a `factor`, so one stock serves a box, a strip (পাতা) or loose tablets.
3. A level's price is `floor(MRP × levelBase / mrpBase)` in whole poisha. The app can never charge above MRP. The bill rounds to the nearest taka, but **never above Σ MRP**.
4. **Batches and expiry are core.** Expiry is required and batch no. is optional. Stock is allocated by FEFO, cart-wide and pack-aware. Expired stock is hard-blocked on the device. A line's price is the **lowest** printed MRP among the sellable batches.
5. **The server never rejects an offline-pushed sale for a pharmacy rule.** It accepts the sale, flags it and shows the owner. The device and the online `prepare` path do the blocking.
6. The movement ledger carries `batchId` and `costDelta`. `batch.qty` and the batch cost are caches that can be rebuilt from movements. Undo, voids and verify-stock all cover batches.
7. The **pilot** ships as Phase 1. It is cut into three slices that can each be merged: 1A ledger and packs, 1B batches with fast purchase and opening-stock entry, 1C a lean offline medicine catalog with "add to shop".
8. Compliance is light and recorded rather than enforced: the antibiotic register is built automatically from sale lines with no prompts, narcotics need a DNC licence, and the "complete the course" note prints on the receipt.
9. Company (expiry) returns reuse purchase returns. A purchase return gets an optional `purchaseId`, batch lines and a "settle later" state. They are grouped by **manufacturer**, not by the supplier the stock was bought from.
10. Deferred: crowd-sourced MRP, the DGDA price crawl, GS1 DataMatrix, Rx photos, temperature log, `product.merge` and Mushak forms. The subdomain branding and the precache split move to Phase 5, just before public launch.

---

## 1. Summary and scope

### 1.1 Goals
1. **Business type.** A per-store `businessType` switches the features on. `pharmacy.hishab.trade` brands the same deployment and makes pharmacy the default choice at signup (D2).
2. **Packs from one stock.**
   - Sell a full box, a strip, loose tablets or a cut strip, all from one base-unit stock.
   - Prices come from MRP and are always rounded down, so a sale never goes above MRP.
3. **Batches and expiry (core).**
   - FEFO allocation that the cashier can override by pinning a batch.
   - Hard block on expired stock, plus near-expiry warnings.
   - Each batch has its own MRP and its own landed cost.
4. **Fast pharmacy purchase entry.**
   - Line fields: box or strip, quantity, bonus (free) quantity, TP, discount %, expiry MM/YY, batch no. (optional) and MRP.
   - The same grid in **opening-stock mode**, plus Excel paste import, so a shop can be loaded on day one.
5. **Medicine catalog.**
   - About 30k BD registered presentations, downloaded once and searchable offline.
   - "Add to my shop" is one tap plus a pack and MRP confirmation.
6. **Light compliance.**
   - Automatic antibiotic register and an optional Rx capture.
   - Narcotics need a DNC licence.
   - Licence and pharmacist details on the receipt, with licence reminders.
7. **Returns and write-offs.**
   - Customer returns at any pack level, going back to the right batch.
   - Company (expiry) returns that can be settled later.
   - Damage write-offs and batch counts.
8. **Reports.** Expiry by month, stock value at cost and at MRP, purchase register, the registers, profit by company, and a reorder list grouped by company.

### 1.2 Non-goals (later, or never)
- **Clinical tools:** drug-interaction checker, dose calculators, refill reminders. They need clinical data and carry liability.
- **Large-business modules:** multi-branch or multi-warehouse, HR, salary, banking, CRM.
- **VAT forms (Mushak 6.3 / 9.1):** later. Most shops are below the ৳50 lakh line.
- **Delivery and online selling:** delivery-order tracking, and online selling (that needs its own licence, s.14(2)).
- **DGDA integrations:** e-prescription, a DGDA reporting API, QR authenticity checks.
- **Ideas list, not scheduled:** temperature log, Rx photo upload, GS1 DataMatrix, crowd-sourced MRP, Model-Pharmacy warnings.
- **Batch and pack UI for grocery shops.** The core supports it, but the UI stays hidden until a later Customize toggle.

---

## 2. Decisions

### 2.1 Already made (restated, not re-opened)
| # | Decision |
|---|---|
| D1 | One app and one codebase. The store setting `businessType` switches features on. Pharmacy code is in `src/features/pharmacy/` and is lazy-loaded. |
| D2 | `pharmacy.hishab.trade` points at the same deployment. The host changes only the branding, the landing content and the signup default. The DB `businessType` decides which features are on. |
| D3 | Pharmacy-only data is kept in separate collections linked to core ones. **Exception: batches and expiry are core.** |
| D4 | A global, read-only medicine catalog lives on the server and is downloaded to the device. A store product exists only when the shop stocks the medicine. It references `catalogId`, and its MRP can be overridden. Medicines missing from the catalog can be added. |

### 2.2 New decisions
| # | Decision | Why |
|---|---|---|
| N1 | **Pack levels are core** (`product.packs`). | Sale and purchase maths need the factor anyway, and grocery shops can use packs later. |
| N2 | **Stock is in the base unit.** Each line keeps `qty` and `unitPrice` **in the line's own unit**, plus an integer `factor` (base units per line unit). Every stock calculation goes through `stockQty(line) = qty × (factor ?? 1)`. | A strip sells at exactly the strip price, and `lineAmount` and `computeTotals` stay unchanged. |
| N3 | **Level price = `floor(mrp × levelBase / mrpPer)`**, an integer number of poisha. | Integer maths, identical on device and server, and always ≤ pro-rata MRP. |
| N4 | **MRP belongs to the batch.** The product holds only the default for the next purchase. A batch also stores `mrpMax`, the highest MRP it has ever had. | DNCRP fines any price above the printed MRP, and prices change often. |
| N5 | **A line's price is the lowest level price among the product's sellable batches**, unless the cashier pins a batch. There are no automatic split lines. | The strip in the customer's hand can never show a lower printed MRP than the one charged. It also removes the split-line logic. |
| N6 | **Batch identity:** `key = batchKey` if a batch no. is given, otherwise `"NB:" + expiry YYYY-MM`. `id = "b_" + base32(sha256(storeId\|productId\|key))[0..20]`, using the synchronous `@noble/hashes` (already a dependency) and a small new base32 helper in `src/lib/ids.ts`. The server recomputes and verifies the id. The key fields are immutable. | Two offline devices entering the same batch end up with one batch, and invoices without a batch no. still work. |
| N7 | **Expiry is required and the batch no. is optional** for `trackBatch` products. "মেয়াদ লেখা নেই" (no expiry printed) is an explicit tick box. | Many wholesaler invoices have no batch no., and expiry is what the shop actually manages. |
| N8 | **Ledger first.** `StockMovement` gains `batchId` and `costDelta`. `batch.qty = Σ qtyDelta`, `batch.costTotal = Σ costDelta` and `batch.costQty = Σ qtyDelta of every movement that carries a costDelta, in or out` are all `$inc` caches that verify-stock can rebuild. Sales carry neither, so selling never moves the average; a transfer-out or a purchase void moves cost and qty together, so the average stays put. | Voids, undo and repair then work for batches as well. |
| N9 | **"Expired" is computed, not stored:** `expiry < today in store.timeZone`, where today = `Date.now() + clockOffsetMs` (the offset the sync engine already records). Only `quarantined`, `recalled` and `merged` are stored statuses. | No nightly job and no sync churn. |
| N10 | **Blocking happens on the device and in online `prepare`. An offline-pushed sale is never rejected for a rule that depends on mutable state** (current MRP, policy, licence, catalog status, Rx reuse). The server accepts it and writes `sale.flags[]` plus an audit entry. The server rejects only payload-intrinsic inconsistencies that an honest device cannot produce. | The medicine and the cash have already moved. Rejecting would trigger `undoLocalEffects` and erase a real sale. This extends today's `previousSellingPrice` / `sale.stalePrice` rule. |
| N11 | **Offline:** the device allocates batches and the allocation travels in the payload. **Online:** `prepare["sale.create"]` allocates with the same pure function. | Replays stay deterministic, and online mode has no local batches. |
| N12 | **The unbatched pool** = `product.stock − Σ batch.qty`. When it is positive it **sells first**, because it is the oldest stock. A purchase that would raise the MRP of a product with a positive pool first converts the pool into a "পুরনো স্টক" (old stock) batch, at the old MRP. **The same conversion runs when `product.update` / `medicine.update` raises the default MRP** while the pool is positive, so old pool stock is never sold above its printed MRP. | Legacy stock is physically the oldest, and it must keep its own lower MRP. |
| N13 | **The base unit of a product is immutable after its first movement.** Migration creates a new product and moves stock with a pair of `rebase` movements. | Otherwise 50 strips would silently become 50 tablets. |
| N14 | **Prescription data rides inside `sale.create`** (an optional `rx` block → `rxRecords/${saleId}:rx`). | Atomic: there are no orphan Rx records, and undo removes both together. |
| N15 | **Company returns reuse purchase returns.** `purchaseId` becomes optional, lines get batch fields, and a new "settle later" state is settled by `purchaseReturn.settle`. | No new document family. The cash drawer already reads returns. |
| N16 | **Bonus is a separate `freeQty` on the purchase line.** The supplier is owed only for paid units. Batch cost = landed amount ÷ (paid + free) base units. | Matches BD and Indian pharmacy practice. |
| N17 | **Bill rounding mode `nearestCapped` (pharmacy default):** round to the nearest taka, but if that would exceed Σ line list amounts (MRP), round down instead. | Rounding down every bill would cost a busy counter about ৳4–5k a month, and the legal goal is only "never above MRP". |
| N18 | **Generic, strength, company and form are searchable** through a new core field, `product.aliases`. | One index, and POS search stays unchanged. |
| N19 | **A strip-size change (10 → 14) means a new product.** A box-size change (50×10 → 51×10) is a product pack edit. Each batch also records the `boxBase` it was bought in, and box lines use the batch's own `boxBase`. | Old boxes are never sold at the new, larger box's price. |
| N20 | **`OP_SCHEMA_VERSION` goes to 2.** The server accepts versions 1 and 2, and v1 payloads are read as `factor = 1` with no batches. Deploy the server before the client. | Otherwise an older server instance would strip `factor` and move 1 tablet for a strip. |

---

## 3. Business type and subdomain

### 3.1 The setting
- The setting key is `store.businessType`, with value `'retail' | 'pharmacy'`. If it is missing, the store is `'retail'`.
- The `setting.set` server handler (`src/server/commands/registry.ts`) copies it onto `stores.businessType`, the same way `store.timeZone` is copied today. Permission: `settings.manage` (owner).
- **The store doc also mirrors the pharmacy enforcement fields**: `pharmacy.cashierMaxDiscountBp`, `store.cashRounding` and `dncLicenceNo` present (yes/no). They are added to the cached `shopGate` projection (`src/server/shop-status.ts`) and passed into `ServerCtx`, so the sale path costs **0 extra reads**.
- **Per-key validation.** Add a `SETTING_SCHEMAS` map (key → zod schema) in `src/schemas/setting.ts`. It is checked by both the local and the server `setting.set`. Today `value` is `z.json()`, so a malformed policy would break enforcement.
- `createStoreWithOwner` (`src/server/onboarding.ts`) takes `businessType` and writes `stores.businessType`. Devices get the type from `/api/stores/current`, so there is no need to seed a settings record (that would also need `allocSeq`). The setting record is created lazily, on the first change.
- `/api/stores/current` returns `businessType`, and `use-auth.tsx` caches it in the profile (`src/auth/session-cache.ts`).
- Hook `useBusinessType()` in `src/hooks/use-business-type.ts`. It reads the Dexie setting, then the cached profile, then falls back to `'retail'`.
- **Pharmacy requires BDT and tax-inclusive prices.** The switch refuses otherwise, because the app also supports EUR and Italy.

### 3.2 Signup and shop creation
- Today `SIGNUP_OPEN` (`src/config/signup.ts`) is off, so **pilots are created from the operator panel** (`src/server/admin-shops.ts`) or with `scripts/create-shop.mjs --type pharmacy`.
- When signup opens, add `businessType` to `ownerSignupSchema` (`src/schemas/auth.ts`).
  - The signup page shows two radio cards: "মুদি / সাধারণ দোকান" and "ফার্মেসি / ওষুধের দোকান".
  - The card is preselected from `window.location.hostname`, with `pharmacy.` meaning pharmacy.
  - `POST /api/stores` reads `Host` as a fallback.
- **Defaults for a pharmacy store come from code, not seeds.** Units are built in (§5.1). `NO_TAX_CONFIG` already means inclusive with tax off. The policy is the defaults in §8.4.

### 3.3 Switching an existing shop
- **retail → pharmacy.** In Phase 1 this is an owner setting only. From Phase 1C it is a wizard:
  1. Check that the store uses BDT and tax-inclusive prices.
  2. Offer "link products to the catalog".
  3. Linking a product whose unit differs from the catalog base unit runs the **rebase** flow (§5.6).
  4. Then offer opening stock entry (§7.5).
- **pharmacy → retail.** The pharmacy-only screens are hidden (Rx, registers, catalog, company returns). **Core FEFO, the expired block and the pack chips keep working for products that have `trackBatch` or `packs`.** No data is deleted.
- Past sales and receipts never change.

### 3.4 Branding by host (Phase 5)
- `src/config/brand.ts` has `brandFor(hostname)`, which returns `{key, name, nameBn, logo, themeColor}`. The pharmacy brand is "Trade Hishab Pharmacy" / "ফার্মেসি হিসাব".
- **Do not rewrite `/`.** `src/app/page.tsx` is the auth redirect and the manifest `start_url`. It is also the SW offline fallback (`sw.ts` `fallbacks.entries: [{url:'/'}]`).
  - Brand the existing pages on the client (login, signup, sidebar, `document.title`, the apple-web-app title meta) with `useSyncExternalStore`, using the default brand as the server snapshot.
  - A marketing page, if wanted, goes on its own path (`/pharmacy-info`).
- **Manifest:** add a static host rewrite in `next.config.ts` `rewrites()`, with `has: [{type:'host', value:'pharmacy\\..*'}]`, mapping `/manifest.webmanifest` → `/manifest-pharmacy.webmanifest`. There is **no `src/proxy.ts`** and no per-request function.
- **A separate origin means its own SW, IndexedDB, cookie and device registration.**
  - Count devices per (user, origin) the same way as today, and document that using both hosts uses two device slots.
  - Mail links use `PHARMACY_APP_URL`, falling back to `BETTER_AUTH_URL`, for pharmacy stores.
  - Add `pharmacy.hishab.trade` to `trustedOrigins` explicitly.

### 3.5 Nav gating
- `navItemsFor(role, businessType)` in `src/config/nav.ts`. For pharmacy:
  - Products is relabelled "ওষুধ ও পণ্য".
  - New items:
    - "মেয়াদ" (needs `stock.adjust`)
    - "রেজিস্টার" (needs `report.view`)
    - "অর্ডার" (needs `sale.create`), from Phase 3
    - "কোম্পানি ফেরত" (needs `purchase.manage`), from Phase 4
- `app-sidebar.tsx` and `bottom-nav.tsx` pass the business type. On mobile the bottom nav stays POS / Sales / Products / Dashboard, and the pharmacy items go under "More".
- Pharmacy routes are static pages under `src/app/(app)/pharmacy/**`. Each shows "not available for this shop" when the store is not a pharmacy.
- **Nav labels, unit names, pack, batch and expiry words, and receipt licence labels go in the core `src/i18n/messages/{en,bn}.json`**, because core UI renders them. Only the strings for pharmacy screens go in `src/features/pharmacy/messages/*.json`, loaded by a nested provider, and `scripts/check-i18n.mjs` is extended to cover them.

### 3.6 Lazy loading and the grocery precache
- **Phase 1 to 4:** pharmacy UI is reached only through `next/dynamic` / `import()` or from `/pharmacy/**` pages, so grocery devices never *execute* it.
  - Add a CI **size budget**: fail if chunks that are only reachable from pharmacy entries exceed 150 KB gz.
  - Until Phase 5 those bytes are still precached on grocery devices. **This is a timing change to D1 and needs owner sign-off (Q1).**
- **Phase 5: precache split based on the manifest** (no marker grep).
  - Compute the split inside the serwist route module at prerender time, as `pageRoutes()` does (a post-build script would run too late).
  - Pharmacy chunks = the chunks referenced by the `(app)/pharmacy/**` client-reference manifests and the `react-loadable-manifest` entries for modules under `src/features/pharmacy/{ui,catalog}`, minus every chunk referenced by any non-pharmacy route or loadable.
  - **The build fails if a chunk appears in both sets.**
  - `sw.ts` caches the pharmacy list in a named cache `pharmacy-<revision>` on a `{type:'precache-pharmacy'}` message, and deletes older revisions on activate.
  - A `CacheFirst` route for `/pharmacy/*` navigations sits **before** the `pages` StaleWhileRevalidate matcher.
  - The client sends the message after login, after each SW update and when `businessType` arrives through a pull.
  - E2E tests: every core route loads offline on a grocery device, and `/pharmacy/expiry` loads offline on a pharmacy device.

---

## 4. Medicine catalog

### 4.1 Sources (legal note)
- **Registry:** the DGHS OCL terminology server, `https://api.tr.ocl.dghs.gov.bd/orgs/MoHFW/sources/DGDA-Drugs/`.
  - About 39.2k records: company, DAR, trade name, dosage form and raw generic content, with ICD-11 ingredient links.
  - Cross-check against the DGDA Allopathic export (41,764 rows on 2026-12-10).
  - Attribution "উৎস: DGDA / DGHS". **Action for the owner:** send DGHS/DGDA a letter asking for permission and for the price file.
- **Pack sizes and MRP:** typed once by the shop on "add to shop" or at the first purchase (they are printed on the box). Operator corrections go in `scripts/catalog/overrides.json`.
  - **No DGDA price crawl.** By the research's own example it is stale (Seclo 20 at ৳4.03 vs ৳6.00 actual), and a wrong prefill is worse than an empty one.
  - **No crowd aggregation** at launch.
- **Never** scrape or bundle medex, Arogga, medEasy or ePharma, or the Kaggle, Hugging Face or Mendeley copies. The medex terms forbid commercial reuse and scraping, and the uploaders of those copies cannot grant rights.
- **Non-medicines** (devices, strips, cosmetics, baby food) are store-created products.
- **Classification seed:** the classes that make up `rx` are defined in the `CatalogItem` type in §4.2. **A registered pharmacist and a lawyer must review the generic → class list against the gazetted Narcotics Control Act 2018 schedule before it is seeded (Q4).** It lives in `overrides.json`, so it can be corrected without a release.

### 4.2 Server data (global, no `storeId`, public)
```ts
// Mongo medCatalogItems (_id = our ULID, never reused)
interface CatalogItem {
  _id: string; v: number;                    // catalog version that last changed this row
  brand: string; brandBn?: string;
  companyId: string; formId: string;
  strength: string;                          // "500 mg", "12.5 mg + 50 mg", "120 mg/5 ml"
  genericIds: string[]; genericText: string;
  dar: { no: string; site?: string; flag?: string }[];   // many, never the key
  rx: 'otc' | 'rx' | 'antibiotic' | 'psychotropic' | 'narcotic' | 'unknown';
  system: 'allopathic' | 'unani' | 'ayurvedic' | 'herbal' | 'homeopathic';
  coldChain: boolean;
  status: 'active' | 'suspended' | 'retired' | 'banned' | 'recalled';
  recallBatchKeys?: string[];                // recall limited to batches, when known
  mergedInto?: string;                       // duplicate cleanup
  packs: { label: string; base: string; inner?: number; outer?: number; mrp?: number; mrpPer?: number;
           source: 'operator' | 'store'; asOf: string }[];   // optional; mostly empty at launch
  tok: string[];                             // search tokens (§4.5)
}
// medCatalogGenerics {_id, name, otc, antibiotic, schedule?}, medCatalogCompanies {_id, name, short, status},
// medCatalogForms {_id, name, nameBn, rawNames[], base, splittable}, medCatalogMeta {version, schema, builtAt, counts}
```
- The `tenant-isolation.test.ts` allow-list names these collections as **global**.
- **Build pipeline** (`scripts/catalog/build.ts`, run by the operator monthly):
  1. Fetch OCL and the DGDA export into `medCatalogRaw`.
  2. Map about 126 raw form names to about 40 canonical forms.
  3. Parse strength out of the generic text.
  4. Match existing items by DAR + brand + strength + form. **Never auto-apply fuzzy matches.** A near miss (same company, Levenshtein ≤ 2) goes into an operator review queue. Unmatched old rows are retired, never deleted, and their ids are never reused.
  5. Apply overrides.
  6. Bump the version and write the snapshot chunks.

### 4.3 Serving (same origin, CSP unchanged)
- The catalog is public registry data, so there is **no auth**. Responses are CDN-cacheable and rate-limited at 60/min per IP.
  - `GET /api/catalog/manifest` → `{version, schema, chunks:[{url, rows, sha256}]}`. `no-cache`.
  - `GET /api/catalog/chunk/{version}/{n}`: gzipped NDJSON, 2,000 rows per chunk, `public, max-age=31536000, immutable`.
- **Phase 1C:** when the version changes, the device downloads the whole snapshot again (about 1.5 MB gz, monthly).
- **Phase 5:** add `GET /api/catalog/delta?since=N`, which falls back to a full download if the device is more than 6 versions behind or the schema changed.

### 4.4 Device download
- The catalog has its own Dexie DB, `hishab-med-catalog`. `clearShopData` must not wipe it, and big imports must not hold `rw` transactions over shop tables.
  ```
  version(1).stores({ items: "id, *tok, companyId, *genericIds, status", generics: "id, *tok",
                      companies: "id", forms: "id", meta: "key" })
  ```
- **Which rows ship:** `active`, `suspended`, `banned` and `recalled`. **Retired rows also ship when they are referenced**: the device keeps every row that a local `pharmacyProducts.catalogId` points at, whatever its status.
- **Import:**
  - Each chunk is imported into staging tables and swapped in when complete, so search never goes blank. Progress is saved in `meta.lastChunk` and the download resumes.
  - The scheduler uses `requestIdleCallback`, with a `setTimeout` fallback for iOS Safari.
  - Call `navigator.storage.persist()` and check the quota before importing (10–20 MB).
- **Download size:** 1.2–2 MB gz. The download is paused when `saveData` is on, with a "Download now" button.
- Sign-out keeps the catalog. "Clear all data" in device settings deletes it.

### 4.5 Local search
- **Tokens are computed on the server:**
  - brand words and generic words
  - the strength number and its unit-joined form ("500", "500mg")
  - form abbreviations (`tab cap syr susp inj drop oint cream inh sach supp`)
  - the company short name
- **Query:**
  1. Normalise with `normalizeSearch`, converting Bangla digits to ASCII.
  2. Require at least 2 characters.
  3. Choose the **most selective token** (the longest alphabetic one) for the Dexie prefix query on `tok`, and match the remaining tokens in memory.
  4. Rank: in-shop items with stock, then exact brand prefix, then brand + strength, then generic. Ties go to the shorter name.
- **Phase 5:** a phonetic skeleton (`~np` tokens, e.g. "seclo" → `~scl`) for typo tolerance, and Bangla transliteration ("নাপা" → "napa"). Add them only after a miss log from pilots shows they are needed.
- **Performance:** fake-indexeddb perf tests do not represent phones. Add an **on-device benchmark** on a mid-range Android, with a target under 50 ms. If it misses, keep a compact in-memory prefix index of `tok` after load.

### 4.6 "Add to my shop"
1. Tap "দোকানে যোগ করুন" on a catalog result. It is available from purchase entry (the most common place), the medicines list and the POS.
2. A sheet opens, prefilled:
   - name `"{brand} {strength} {formAbbr}"`
   - base unit from the form
   - aliases `"{generic} {strength} {company}"`
   - rx class and cold-chain flag
3. The user confirms **two things**: the pack ("১ বক্স = [১০] পাতা × [১০] ট্যাব") and the MRP printed on the box or strip. An optional third field is "now on shelf: qty + expiry", which writes opening stock.
4. Saving runs **`medicine.create`** (product.create permission). It writes the core product (`trackBatch:true`, `packs`, `aliases`) and the 1:1 `pharmacyProducts/${productId}:ph` in one op.
5. **Duplicate rule:** if a product with the same `(catalogId, strip base)` already exists, the sheet opens that product. A different strip size is allowed as a second product (N19). Its name then shows the pack: "Seclo 20 Cap (14's)".
6. **Cashiers** (who only have `sale.create`) use **`medicine.quickAdd`** from the POS. It takes the catalog item only, has no cost, the MRP comes from what the cashier reads off the box, and the product is marked `review:true` for a manager. The product is `stockStatus:'uncounted'` (§6.7).

### 4.7 Overrides, custom medicines, catalog changes
- **`pharmacyProducts` stores compact keys** (`catalogId`, `genericIds`, `companyId`, `formId`) plus `rxClass` and an `overrides[]` list.
  - Display text is read live from the catalog. The keys survive a catalog retire or merge.
  - **A store override of the rx class may only be stricter** (otc → rx is allowed, narcotic → otc is refused).
- **Sale lines of pharmacy products snapshot `ph: {rx, gen}`** (rx class and generic text). Registers read only these snapshots, so later catalog edits never rewrite history.
- **Custom medicine** (not in the catalog): created with `catalogId:null`. It gets a grey "তালিকায় নেই" tag and appears in the "possibly unregistered" list. It is never blocked.
- **Catalog changes for stocked items** (Phase 2 shows badges; until then only the ban/recall row applies):

| Change upstream | Behaviour |
|---|---|
| Generic, company or form text | Applied automatically (read live) |
| Brand name | "আপডেট আছে" badge; owner accepts |
| Box count | Badge; on accept it applies to future purchases. Old batches keep `boxBase` (N19) |
| Strip size | "নতুন প্যাক সাইজ — আলাদা পণ্য হিসেবে যোগ করুন" (add as a separate product) |
| Rx class | Applied live; the store keeps the stricter of the two |
| `banned` (product-wide) | POS blocks the sale. The owner can mark "যাচাই করেছি, বৈধ" ("checked, legal") with a reason (audited) until the next catalog version |
| `recalled` with `recallBatchKeys` | Only those batches are blocked and listed for company return |
| `suspended` / `retired` | Info badge only; sale allowed |

---

## 5. Pack and unit model

### 5.1 Units
Add these codes to `DEFAULT_UNITS` (`src/lib/units.ts`) with `pharmacyOnly: true`. Pass `businessType` into `mergeUnits`, `useUnits` and `makeUnitHelpers` so retail shops do not see them. Unit names go in the core messages under `units.*`.

| code | en | bn | dec |
|---|---|---|---|
| `tab` | Tablet | ট্যাবলেট | 0 |
| `cap` | Capsule | ক্যাপসুল | 0 |
| `strip` | Strip | পাতা | 0 |
| `box` (exists) | Box | বক্স | 0 |
| `bottle` (exists) | Bottle | বোতল | 0 |
| `vial` | Vial | ভায়াল | 0 |
| `amp` | Ampoule | অ্যাম্পুল | 0 |
| `tube` | Tube | টিউব | 0 |
| `sachet` | Sachet | স্যাশে | 0 |
| `supp` | Suppository | সাপোজিটরি | 0 |
| `respule` | Respule | রেসপিউল | 0 |
| `pot` | Pot/jar | কৌটা | 0 |
| `inhaler` | Inhaler | ইনহেলার | 0 |
| `pen` | Pen | পেন | 0 |
| `pcs` (exists) | Piece | পিস | 0 |

- **`unit.save` refuses decimals > 0** for pharmacy units and for any unit that is the base of a product with packs. This keeps `qty` a multiple of 1000, so `lineTotal`'s `divRound` cannot round above pro-rata MRP.
- **Unit-chip search accepts synonyms**: পাতা = স্ট্রিপ, বক্স = প্যাকেট, ট্যাব = টা / পিস.

### 5.2 Product pack definition (core)
```ts
interface PackLevel {
  unit: UnitCode;      // 'strip' | 'box' | ...
  base: number;        // integer base units in ONE of this level, ≥ 2, multiple of the level below
  barcode?: string;    // a box EAN adds a box, a strip EAN adds a strip
}
interface Product {    // existing fields unchanged
  unit: UnitCode;      // BASE unit; immutable after the first movement (N13)
  sellingPrice: number;  // poisha per base unit (retail list price; pharmacy: derived default)
  purchasePrice: number; // poisha per base unit (last landed cost)
  packs?: PackLevel[];   // ascending; absent = single-unit product (all grocery today)
  mrp?: number; mrpPer?: number;  // pharmacy: DEFAULT MRP anchor for the next purchase / unbatched pool
  trackBatch?: boolean;  // default false
  aliases?: string;      // extra search text
  maxDiscountBp?: number;// pharmacy: 0 = no discount on this product (insulin, baby formula)
  stockStatus?: 'uncounted' | 'tracked';  // pharmacy migration aid (§6.7)
  replacedBy?: string;   // set by the rebase flow
}
```
- **Rules:**
  - At most 3 levels including the base.
  - Each level is a multiple of the one below it (strip 10 and box 100 is valid; strip 10 and box 25 is not).
  - Every level appears as a POS chip. There is no sell/buy flag and no `looseSale` (simplicity).
  - Retail products keep `sellingPrice` as their price. A pack `price` override for grocery shops comes with the Phase 6+ toggle.
- **Low-stock threshold** is entered in any level ("৫ পাতা") and stored in base milli-units. Reorder quantities are shown in the largest level, rounded up ("৩ বক্স").

### 5.3 Prices per level (exact rules)
One module, `src/lib/packs.ts`, is used by the device, the server, `prepare` and the overlays:
```ts
export const levelPrice = (mrp: number, mrpPer: number, base: number) => Math.floor((mrp * base) / mrpPer);
export const stockQty = (l: { qty: number; factor?: number; freeQty?: number }) =>
  (l.qty + (l.freeQty ?? 0)) * (l.factor ?? 1);                 // milli base units
export function formatPackQty(milliBase: number, packs, unit, locale): string  // "৯ বক্স ১ পাতা ৩ ট্যাব"
```
- **MRP anchor.** The anchor is `(mrp, mrpPer)` stored on the batch, taken from the level whose MRP is printed (box, strip or tablet).
  - If a box and a strip print different MRPs, purchase entry asks which one to use ("বক্সে ৪৫৫, পাতায় ১৫২ লেখা — কোনটি?").
  - Each batch has exactly one anchor.
- **Line amount** = `lineTotal(unitPrice, qty)` = `unitPrice × count`, because qty is a whole count × 1000.
- **The level price a line uses (N5):**
  - **Not pinned:** `min over sellable batches b (qty > 0, active, not expired) of levelPrice(b.mrp, b.mrpPer, levelBase(b))`. A positive unbatched pool also counts, at the product default MRP.
  - **Pinned:** that batch's own level price.
  - `levelBase(b)` is the batch's `boxBase` for the box level, and the product's pack base for the other levels.
- **Price ceiling.** A shop can sell below the level price (that is a discount) but never above it. Products with no MRP at all (services, devices without MRP) use the retail rule (`sale.priceOverride`). `kind:'service'` products (injection push, BP check, delivery) have no stock and no MRP check.

### 5.4 Worked examples (prices)
**A. 3×10 tablets, box MRP ৳450.** Base `tab`, strip 10, box 30. Anchor `45000/30`.

| Level | Formula | Price |
|---|---|---|
| tab | floor(45000×1/30) | ৳15.00 |
| strip | floor(45000×10/30) | ৳150.00 |
| box | floor(45000×30/30) | ৳450.00 |

13 tablets: one `tab` line, 13 × 15.00 = ৳195.00. This equals 1 strip + 3 tabs. Stock −13.

**B. 3×10 tablets, box MRP ৳455 (uneven).**

| Level | Formula | Price |
|---|---|---|
| tab | floor(1516.67) | ৳15.16 |
| strip | floor(15166.67) | ৳151.66 |
| box | — | ৳455.00 |

- 7 tablets: 7 × 15.16 = **৳106.12**. Exact pro-rata is 106.1667, so the customer saves 4.7 poisha.
- 30 tablets sold one at a time: ৳454.80, which is under MRP. 3 strips sold one at a time: ৳454.98.
- The shop loses less than 1 poisha per unit sold. Accepted.

**C. 10×10, box MRP ৳1,000.**
- tab ৳10, strip ৳100, box ৳1,000.
- "2 পাতা আর 4টা" is two lines: ৳200 + ৳40 = ৳240.
- Stock 500 → 476 is shown as "৪ বক্স ৭ পাতা ৬ ট্যাব".

**D. Napa 500, box 51×10, tablet MRP ৳1.20.** Anchor `120/1`: tab ৳1.20, strip ৳12.00, box (510) ৳612.00.

**E. Seclo 20, 12×10, ৳6.00 per capsule.** Strip ৳60, box ৳720. A 14's strip version is a separate product, "Seclo 20 Cap (14's)".

**F. Syrup, 100 ml bottle, MRP ৳85.** Base `bottle`, no packs, whole bottles only. 2 bottles = ৳170.

**G. Injection, box of 5 ampoules, MRP ৳250.** Ampoule ৳50.00, box ৳250.00. Loose ampoules are allowed.

**H. Insulin cartridges, box of 5, MRP ৳3,750.** Base `pcs`, so a cartridge is ৳750. `coldChain` means returns are not restocked by default.

**I. 5% discount on example B, 1 strip.**
- Discount = round(15166 × 500 / 10000) = 758, so the net is ৳144.08.
- `nearestCapped` rounding → ৳144 (−8), which is ≤ the list ৳151.66.

**J. Rounding cap.** A bill of 1 box + 1 strip + 7 tabs (example B) is ৳455.00 + ৳151.66 + ৳106.12 = ৳712.78.
- Nearest taka would be ৳713, which is above Σ MRP ৳712.78.
- So the bill is **capped down to ৳712** (rounding −78).

**K. Two batches, government MRP cut (N5).**
- Product B. Batch X: old MRP box ৳480 (strip ৳160.00), 40 tabs. Batch Y: new MRP ৳455 (strip ৳151.66), 300 tabs.
- 1 strip: FEFO allocates from X (stock), but the price is min(160.00, 151.66) = **৳151.66**. The customer is never charged above the lower printed price.
- The shop gives up ৳8.34 per strip until X runs out. The banner on the batch tab offers "পুরনো ব্যাচের MRP কমান" (lower the old batch's MRP), manager+.

### 5.5 Selling full, partial, loose, cut strip
- **Unit chips** on each POS line show all levels (`[ট্যাব] [পাতা] [বক্স]`). The default chip is the strip if there is one, otherwise the base unit. `Alt+U` cycles through them.
- **Cut strip:** nothing extra is stored.
  - Product breakdown = the sum of the per-batch breakdowns, with loose tabs shown separately when they are spread across batches: "৮ পাতা + ১০ খুচরা" (8 strips + 10 loose).
  - "Whole strips returnable" per batch = floor(batch.qty / strip base).
- **Whole-only products** (liquids, creams, inhalers) have no packs.
- **Every level is integer-only.** Typing "1.5" strips is refused with the hint "১ পাতা ৫ ট্যাব লিখুন" (write 1 strip 5 tabs).
- **Pack edited later:** sale and purchase lines snapshot `factor`, and returns use the snapshot.

### 5.6 Rebase (changing the base unit of a product with history)
- `product.update` refuses a `unit` change if the product has any movement or `stock ≠ 0`. This is checked locally and in the server `masterUpdate`.
- **`product.rebase {id, fromId, newProduct, factor}`** creates a new product in the new base unit.
  - It writes `rebase_out` on the old product (−stock) and `rebase_in` on the new one (+stock × factor).
  - Cost is old `purchasePrice ÷ factor`.
  - The old product gets `replacedBy` and is hidden.
- Old sale lines keep the old product id. Used by "link to catalog" and the retail → pharmacy wizard.

---

## 6. Batches and expiry (core)

### 6.1 Batch record
```ts
interface Batch {                // collection: batches (core, synced)
  id: string;                    // N6
  storeId: string; productId: string;
  batchNo: string;               // as printed, may be ""
  batchKey: string;              // NFKC → Bangla digits to ASCII → upper → strip [\s\-./]
  expiry: string;                // "2027-07-31"; "9999-12-31" = no expiry (sentinel; IndexedDB can't index null)
  mfgDate?: string | null;       // MM/YY → first day of month
  mrp?: number; mrpPer?: number; // anchor
  mrpMax: number;                // highest MRP this batch ever had (server check, N10)
  previousMrp?: number; mrpChangedAt?: string;
  boxBase?: number;              // box size this batch was bought in (N19)
  qty: number;                   // milli base, CACHE = Σ movements.qtyDelta (batchId)
  costTotal: number;             // CACHE = Σ movements.costDelta
  costQty: number;               // CACHE = Σ qtyDelta of every movement with a costDelta (in AND out; sales have none)
  supplierId?: string | null; firstPurchaseId?: string | null;
  receivedAt: string;            // "1970-01-01" for the old-stock batch (N12)
  status: 'active' | 'quarantined' | 'recalled' | 'merged';
  mergedInto?: string | null; quarantineOf?: string | null;
  stub?: boolean;                // created by a sale that referenced an unknown id
  note?: string;
  fieldVersions: Record<string, number>; version: number; syncSeq: number;
  createdAt: string; updatedAt: string;
}
interface StockMovement { /* + */ batchId?: string | null; costDelta?: number; reason?: string }
```
- **Average cost per base unit** = `costQty > 0 ? costTotal / (costQty/1000) : product.purchasePrice`.
  - A line's cost = `round(avg × allocBase)`.
  - Compute the average first, so the multiplication cannot overflow.
- **`costDelta` by movement:**

| Movement | `costDelta` |
|---|---|
| Purchase in | Its landed share |
| Opening / adjust-in / quick-add | `lineTotal(product.purchasePrice, qty)` (qty is milli base units) |
| Adjust-out / write-off / company return out | `−lineTotal(avg, qty)`, and the same qty leaves `costQty` |
| Transfer-in | `lineTotal(avgFrom, qty)` |
| Transfer-out | `−lineTotal(avgFrom, qty)` (both sides balance, and `costQty` moves with it) |
| Replacement-in | The claim value (§9.3) |
| Sales | None (cost is snapshotted on the sale line) |
| Voids and undo | Copy `−costDelta` |

- **Batch number and expiry month are immutable.**
  - A correction creates the right batch and transfers the whole quantity. The old batch becomes `status:'merged', mergedInto`.
  - `resolveBatchId()` follows `mergedInto` (device and server share the same function). Voids, returns and claims that target a merged batch use it.
- **Partial quarantine:** transfer into a twin batch, id = `hash(batchId + ':q')`, `status:'quarantined'`, `quarantineOf`. The twin keeps the same batch no., expiry, MRP and average cost.

### 6.2 Relation to `product.stock`
- `product.stock` = Σ all movements (unchanged). `batch.qty` = Σ movements with that `batchId`.
- **Unbatched pool** = `product.stock − Σ batch.qty`. It sells **first** when it is positive (N12).
- **Sellable** = Σ eligible batch qty + max(0, pool).
  - Pharmacy lists, low-stock/reorder, the "বিকল্প" (alternatives) trigger and the search badges use *sellable*, not `product.stock`. Example: "স্টক ১২ পাতা (মেয়াদ শেষ ৩)" (stock 12 strips, 3 expired).
  - On the device sellable is computed live; on the server through a `$lookup`. A spec parity test covers both.
- Grocery products (`trackBatch` off) use only the pool, so nothing changes for them.

### 6.3 FEFO allocation (cart-wide, pack-aware)
`allocateCart(lines, batchesByProduct, todayYmd)` in `src/lib/batches.ts` is a pure function. It is used by the POS, by `use-complete-sale.ts` at Complete, and by `prepare["sale.create"]`.
1. **Eligible batches:** `status === 'active'`, `expiry >= today`, `qty > 0`.
   - **Order:** positive pool first, then expiry ascending (the sentinel comes last), then `receivedAt`, then id.
   - Batches are loaded by the `productId` index and sorted in memory with a shared comparator. Never query through the `expiry` index.
2. **Pinned lines first.** A pin supplies up to the batch qty. Any remainder goes through FEFO with a notice. Selling past a pin into negative needs a manager.
3. **Unpinned lines in cart order**, against the remaining qty map, so two lines of the same product never double-book a batch.
   - **Lines above the base level take whole units from a single batch** (FEFO among batches with qty ≥ level base).
   - Only when no batch can supply a whole unit does the line split: at the largest level that divides each part. The cashier sees "বক্সটি দুই ব্যাচ থেকে" (this box comes from two batches).
4. **Shortage:**
   - If the product has expired or quarantined stock that could cover the shortfall, **block**: "শুধু মেয়াদ শেষ / আলাদা রাখা স্টক আছে — বিক্রি করা যাবে না" (only expired or set-aside stock — cannot sell).
   - Otherwise the remainder goes to the pool (`batchId:null`), which may go negative. This is allowed:
     - for a cashier, only on `stockStatus:'uncounted'` products, i.e. migrating or quick-added ones
     - otherwise with a manager action "নতুন মাল এসেছে, এন্ট্রি হয়নি" (new stock arrived, not yet entered), which is audited
   - **Device allocation never pushes a real batch negative.** Only concurrent offline sales can do that.
5. **Output per line:** `batches: [{batchId|null, qty /*milli base*/, mrp, mrpPer}]` with Σ = `qty × factor`. Also `priceRef {batchId|null, mrp, mrpPer}`, the anchor that gave the line its price. Up to 20 allocations per line. Beyond that the device splits the line.
6. **When it re-runs:** on every cart change, and again at Complete with the current `todayYmd`. If a re-priced unpinned line got cheaper, it is updated silently. **A price never goes up without a "দাম বদলেছে" (price changed) confirm.**

**FEFO worked example** (Product B, box 30, strip 10):

| Batch | Expiry | Qty (tabs) | Box MRP |
|---|---|---|---|
| pool (old stock) | — | 6 | ৳455 |
| X | 2027-03-31 | 20 | ৳455 |
| Y | 2027-11-30 | 300 | ৳455 |

- **Line 1, 1 box:** the pool and X can't supply a whole box, so the box comes from Y. Allocation Y 30.
- **Line 2, 1 strip:** the pool has 6 < 10, so the strip comes from X. Allocation X 10, X left 10.
- **Line 3, 15 tabs (base level):** pool 6 + X 9. Allocations `[{null,6},{X,9}]`. Price 15 × 15.16 = ৳227.40.
- **Result:** pool 0, X 1, Y 270. The receipt lists batches X and Y.

### 6.4 Expired and near-expiry
| State | Rule |
|---|---|
| Expired (`expiry < today`, store tz) | **Hard block on the device and in online prepare.** FEFO skips it. A pinned expired batch is refused: "মেয়াদ শেষ — বিক্রি করা যাবে না" (expired — cannot sell). No override for any role. |
| Quarantined, recalled or merged | Not sellable |
| ≤ 90 days (fixed) | Amber tag on the line and in search; sale allowed |
| No expiry (sentinel) | No alerts, sorted last |

- **Expiry exactly today** is sellable through 23:59:59 store tz. `daysLeft` is in calendar days, using the same function everywhere.
- **Wrong clock:**
  - `todayYmd` is computed from `Date.now() + clockOffsetMs`, in store tz (never the device tz), at every allocation.
  - If the device's clock is behind the last server time seen by more than an hour, or the skew is over 24 h, the POS refuses batch sales with "ফোনের তারিখ/সময় ঠিক করুন" (fix the phone's date and time).
  - The server flags `expiredBatch` if the expiry is before the sale date as of either `opCreatedAt` or the receive time (adjusted by the device's last offset). It flags `clockSkew` if createdAt > receivedAt + 10 min.
- **Extending a batch's expiry** (new > old, or past → future) is only possible as a correction (§6.1, new batch + transfer). It needs the **owner**, a reason, and an audit entry `batch.expiryCorrected`, shown on the dashboard.

### 6.5 Items without batch or expiry
- `trackBatch:false` (surgical items, cosmetics, baby food if the shop prefers): pool only, no prompts.
- `trackBatch:true` with "মেয়াদ লেখা নেই" (no expiry printed): the sentinel expiry, sorted last.
- Switching `trackBatch` on later: the existing stock becomes the pool, and the opening-stock grid (§7.5) splits it into batches.

### 6.6 Server handling of `sale.create`
1. **Old payloads.** v1 payloads, or lines without `batches`, are treated as unbatched. If Σ allocations ≠ `qty × factor`, the remainder goes to the pool and the sale is flagged `allocMismatch`.
2. **Batch ids.** One `find` for all batch ids, filtered by `{_id, storeId}`.
   - **Unknown id:** upsert a stub using the descriptive fields the allocation carries (`batchNo`, `expiry`, MRP), with `stub:true` and `fieldVersions` set on insert.
   - **Id of another product:** the allocation goes to the pool, with an audit entry.
   - **Mongo error 11000 on batches** is mapped to that same unbatched + audit path, **never** to `retry`.
3. **Stock and cost.** A bulk `$inc` on `batches.qty`, and movement ids per §14.2. The line's `unitCost` = Σ of the allocations' average costs ÷ count.
4. **Price checks (N10).**
   - **List price and cost per line unit first.** Today `saleCreate` sets `listPrice = product.sellingPrice` and `unitCost = product.purchasePrice` (both per base unit, `src/server/commands/sales.ts` ~line 231) and rejects any line where `unitPrice !== listPrice` without `sale.priceOverride`. Left as is, **every cashier strip or box sale would be rejected and then erased on the device**, and a strip line's COGS would be a tenth of the truth. So: `listPrice := levelPrice(priceRef.mrp, priceRef.mrpPer, levelBase)` when the line has a `priceRef`, else `sellingPrice × factor`; `unitCost := (Σ allocation costs) ÷ count` for batched lines, else `purchasePrice × factor`. The same rule goes into `src/stores/cart.ts`, local `src/commands/local/sales.ts`, `overlay*` and `prepare`. This is **Phase 1A** work (it ships with `factor`).
   - **Reject** only if `unitPrice > levelPrice(priceRef.mrp, priceRef.mrpPer, factor-level base)`, i.e. the payload contradicts itself.
   - **Flag (don't reject)** `aboveMrp` if `priceRef.mrp > batch.mrpMax`. Flag `staleMrp` if the price matches `previousMrp` and `mrpChangedAt > opCreatedAt`.
   - The existing retail stale-price check becomes factor-aware: it compares against `levelPrice` at the old price.
5. **Policy flags (never rejected when pushed):** `capExceeded`, `noDncLicence`, `rxReused`, `bannedItem`, `expiredBatch`, `roundingMismatch`. They are written to `sale.flags[]` plus an audit entry, and feed the owner's **"ব্যতিক্রম" (exceptions)** dashboard list.
6. **The online path** (`prepare["sale.create"]`) runs `allocateCart` inside the transaction and **rejects** expired, blocked, banned and over-cap sales with `PrepareRejection`, because nothing has left the shop yet. Batches go into `ctx.scratch` so `saleCreate` doesn't read them again.
7. **Retail stores** are unchanged.

### 6.7 Negative stock and migration
- **Two devices sell the last strip offline**, so batch X ends at −10. Both sales are kept. The fix happens in "স্টকে সমস্যা" (stock problems) on the Expiry screen, tab 3:
  - "অন্য ব্যাচ থেকে সরান" (move from another batch): a `batch.transfer` pair.
  - "গুনে ঠিক করুন" (count and fix): the expiry check (§9.5).
- **`stockStatus:'uncounted'`:**
  - Set on products created by quick-add or migration.
  - They are left out of stock problems and summarised in one card, "শুরুর স্টক বাকি: ৪১২টি" (opening stock still to enter: 412), which links to the opening-stock grid.
  - The first purchase, opening entry or count sets `'tracked'`. A negative pool is offered for one-tap netting ("বিক্রি হয়েছে আগেই — মিলিয়ে দিন", sold earlier — reconcile), which writes a transfer from the new batch into the pool.
- **No `blockZeroStockOnline`.** A device cannot know whether other devices have unsynced sales.

---

## 7. Purchase flow (pharmacy)

### 7.1 Purchase line (core schema, `src/schemas/purchase.ts`)
```ts
purchaseLineInput = z.object({
  ...existing,
  factor: z.number().int().min(1).max(100_000).default(1),
  qty: z.number().int().min(0),                 // paid qty, milli line-units (was min(1))
  freeQty: z.number().int().min(0).default(0),  // bonus, milli line-units
  unitCost: z.number().int().min(0),            // TP per line unit (was min(1))
  batchNo: text(40).default(""),
  expiry: z.iso.date().nullable().default(null),// required by the UI when trackBatch; null only with "no expiry"
  mfgDate: z.iso.date().nullable().default(null),
  mrp: money.optional(), mrpPer: z.number().int().min(1).optional(),
  batchId: z.string().nullable().default(null), // device fills; server recomputes and verifies (N6)
  landedValue: money.optional(),                // replacement lines: cost without supplier due (§9.3)
})
.refine(l => l.qty + l.freeQty > 0)
.refine(l => l.qty === 0 ? l.unitCost === 0 : l.unitCost > 0)
.refine(l => stockQty(l) <= 1e12)
purchaseBase += { extraCost: money.default(0), dueDate: z.iso.date().nullable().default(null),
                  poolToBatch?: { productId, batchId, mrp, mrpPer }[] }   // N12
```
- **One pure module, `src/lib/purchase-math.ts`:** `purchaseTotals(lines, discount, paid, extraCost)` and `landedCosts(lines, discount, extraCost)`.
  - Cumulative `divRound` shares, like `shareDiscount`, so the shares sum exactly.
  - `extraCost` is spread by value, or by base qty when the paid value is 0.
  - Used by the local handler, the server handler, `overlayPurchase` and the schema refine.
  - Old purchases have `extraCost = 0`, so their totals are identical.
- **Supplier due** = total − paid. Free units add nothing to it.
- **The stored `PurchaseItem`** (local type and server doc) keeps `factor`, `freeQty`, `batchId`, `expiry` and its landed share, so purchase returns (1B), purchase voids and the purchase register can work from the stored items alone.
- **Batch receipt:** the server's `upsertBatch(ctx, meta)` recomputes the id from `ctx.storeId`.
  - **New batch:** insert with all fields and `fieldVersions`.
  - **Existing stub:** `$set` the descriptive fields and clear `stub`.
  - **Existing batch with a different MRP:**
    - Lower: applied, with an audit entry.
    - Higher: not written. It is kept on the purchase item and flagged `mrpMismatch` for the owner.
  - **Existing batch with a different exact expiry day:** stored on the item and flagged.
- **`updateCosts`:** `product.purchasePrice = round(landed ÷ base units incl. free)`. The product default MRP becomes the new MRP. **Older batches are never touched.** Lines that are only free goods do not update `purchasePrice`.
- **Cross-product bonus** ("10 boxes of X, 1 box of Y free"): the free line gets `bonusForLine: i`. Its value can optionally be moved into line i's landed cost (a toggle, default off).
- **Physician samples and government supply:** no schema field. A help note on the purchase screen says they cannot be sold.

### 7.2 Worked purchase example
Invoice from Square: Product B (3×10, MRP ৳455). 10 boxes at TP ৳382.50, bonus 1 box, 2% discount, no VAT, batch "BX-2307A", expiry 07/27.

| Field | Value |
|---|---|
| line unit / factor | box / 30 |
| qty / freeQty | 10 / 1 box |
| unitCost | 38250 |
| line discount 2% | 7650 |
| landed | 374850 poisha |
| base units in | 11 × 30 = 330 tabs |
| batch avg cost | 374850 / 330 = 1135.9 poisha/tab |
| supplier due added | ৳3,748.50 |
| stock | +330 tabs in `b_…` (key `BX2307A`, expiry 2027-07-31, boxBase 30) |
| strip sale at 5% off | net 14408; cost round(1135.9×10) = 11359; profit ৳30.49 before bill rounding (৳30.41 on a one-line bill rounded to ৳144) |

**Same invoice without a batch no.:** key `NB:2027-07`. A second expiry-07/27 invoice without a batch no. merges into the same batch, and its cost averages within the batch.

### 7.3 TP input modes (Phase 3; Phase 1 has mode a)
The TP cell has three modes, remembered per supplier. All of them compute `unitCost` on the device.
- **(a) TP**, typed directly.
- **(b) TP + VAT%**, with a supplier default VAT % (company invoices print TP and VAT). Example: TP ৳382.50 + 2.4% → ৳391.68.
- **(c) MRP − x%**, the wholesaler commission. Example: box MRP ৳455 − 12% = ৳400.40.

### 7.4 Entry screen (fast)
- **Typing order per row:** ওষুধ (medicine; search covers the shop and the catalog) → ইউনিট (unit) → পরিমাণ (qty) → ফ্রি (free) → TP → ছাড়% (discount %) → **মেয়াদ MM/YY (expiry)** → ব্যাচ নং (batch no., optional) → MRP.
  - `Enter` moves to the next field and adds a new row at the end.
  - `Ctrl+D` copies the batch and expiry of the last batch of this product.
- **Prefills:** MRP from the product default, highlighted if it differs from the last batch. TP from the last purchase of this product from this supplier.
- **MRP sanity:** a difference of more than 20% from the last batch MRP or the catalog needs a confirm. This guards against typing 45 for 455.
- **Expiry parser** (`src/lib/expiry.ts`):
  - Converts Bangla digits to ASCII first.
  - Accepts `0727`, `07/27`, `7/2027`, `07-27`, `07 2027`, `072027`, `JUL 27`, `JUL-2027`, `EXP: JUL-27`, and `31/07/2027` (full dates are DD/MM/YYYY only).
  - YY → 2000+YY. More than 15 years ahead is refused, and month > 12 is refused.
  - An expiry MM/YY → the last day of the month (`02/28` → 2028-02-29). An mfg MM/YY → the 1st.
  - A "Use before" toggle means the last day of the previous month.
  - Expiry in the past → refused, with "কোম্পানি ফেরত তৈরি করুন" (create a company return). Expiry < 180 days → amber "স্বল্প মেয়াদ" (short expiry), saving still allowed. Expiry ≤ mfg → refused.
- **Batch no.:** "did you mean" against this product's batch keys. **Same key with a different expiry** → a prompt on the existing batch ("ব্যাচ BX2307A-এর মেয়াদ ০৭/২৭ লেখা আছে — ঠিক করবেন?", batch BX2307A is recorded as 07/27 — correct it?). It does not create a second batch, because the key is the identity.
- **Box size differs from the product's box level:** "এই চালানে বক্স = ৫১×১০?" (is a box 51×10 on this invoice?) sets the batch `boxBase`. A **strip size** that differs offers "আলাদা পণ্য হিসেবে যোগ করুন" (add as a separate product).
- **Pool conversion (N12):** if the product has a positive pool and the new MRP is higher, the device adds a `poolToBatch` entry. The pool becomes an "পুরনো স্টক" (old stock) batch at the old MRP.
- **Supplier invoice no.** exists already (`invoiceRef`). Add the optional `dueDate` (credit days) in Phase 3.

### 7.5 Opening stock (Phase 1B; the onboarding path)
- **"শুরুর স্টক" (opening stock) mode of the same grid:** no supplier and no payment. Cost is optional (it defaults to 0, so margins show as unknown).
  - Columns: medicine, unit, qty, expiry, batch (optional), MRP.
  - It writes **`stock.opening`**, root id `${id}`, with movements `${id}:m${i}` of type `opening`, each with a `batchId`.
- **Excel paste import:** extend the existing setup import (`src/setup/rows.ts`, `src/lib/paste-table.ts`, `MAX_SETUP_ROWS` 500 per paste) with columns for strip size, box size, batch, expiry, MRP and qty.
  - Each row is validated: expiry is parsed, MRP must be > 0, and the base unit is derived.
  - Rows are matched against the catalog when it is present, otherwise created as custom medicines.
- **Target:** a pharmacist enters **200 opening items in under one hour**.

### 7.6 Short list and reorder (Phase 3)
- **"ঘাটতি খাতা" (short list)** is the pharmacy collection `shortList`. Any staff member taps "ঘাটতিতে যোগ" (add to short list) at the POS.
  - Fields: item, qty wanted, customer phone (optional), and an optional advance.
  - Advance (অগ্রিম): recorded as a customer deposit using the existing customer credit, and applied when the item is sold to that customer.
  - `shortList.add` is opened to cashiers; note this widens the `actorIsProven` assumption (§14).
- **Reorder:** sellable ≤ threshold, grouped by generic + strength + form (so 3 omeprazole 20 brands are not all flagged when one is in stock), then by **manufacturer company**.
- **"আজকের অর্ডার" (today's order):** both lists grouped by company. Quantities are shown in boxes, rounded up. Share to WhatsApp as text, or print. Receiving a purchase closes the matching rows.

---

## 8. Selling at the counter

### 8.1 Search
- **One search box:** shop products (`searchProducts`, now including `aliases`) and, below a divider, catalog items the shop doesn't stock ("তালিকা থেকে — দোকানে নেই").
- **Each result shows:** name with strength (and pack size when two products share a catalog id), company, **sellable "৯ পাতা ৫ ট্যাব"**, the nearest expiry (amber within 90 days), and the strip price.
- **Barcode:**
  - `findProductByCode` returns `{productId, factor}`, checking the product barcode and `PackLevel.barcode`. A box EAN adds one box.
  - If a code matches more than one product or level, a picker opens.
  - Codes must be unique per store; a duplicate gives a warning.
- **A catalog item not in the shop:** `medicine.quickAdd` (§4.6), which takes MRP and pack and an optional "on shelf now" qty + expiry.
- **Out of stock → "বিকল্প (৩)" (alternatives), Phase 2:** in-stock products with the same generic + strength + form, with price (and margin for manager+).
  - Choosing one adds it with `lineNote: "Napa-র বদলে"` (instead of Napa).
  - "কোথাও নেই" (none anywhere) → short list.
- **Before the catalog has downloaded:** shop-product search only, plus the banner "ওষুধের তালিকা নামানো হচ্ছে…" (medicine list downloading). There is no server search fallback.

### 8.2 Line model (core, `src/schemas/sale.ts`)
```ts
saleLineInput.extend({
  factor: z.number().int().min(1).max(100_000).default(1),
  batches: z.array(z.object({ batchId: z.string().nullable(), qty: z.number().int().min(1),
            batchNo: z.string().optional(), expiry: z.string().optional(),
            mrp: z.number().int().optional(), mrpPer: z.number().int().optional() })).max(20).optional(),
  priceRef: z.object({ batchId: z.string().nullable(), mrp: z.number().int(), mrpPer: z.number().int() }).optional(),
  lineNote: text(60).default(""),
  ph: z.object({ rx: z.string(), gen: z.string() }).optional(),   // register snapshot
}).superRefine((l, ctx) => { /* Σ batches.qty === qty × factor; qty × factor ≤ 1e12 */ })
// ⚠ The Σ refine and .max(20) go on the DEVICE INPUT schema only. The PAYLOAD schema stays lenient
// (any count, any sum): a failed payload parse returns INVALID_PAYLOAD (src/server/sync/push.ts), which
// rejects the op and erases the sale on the device — the §6.6 step 1 repair would never run.
// saleBase.rounding: min(-99).max(50); rx: pharmacyRxBlock.optional()
```
- **`StoredSaleItem` and the local `SaleItem` store `factor`, `batches`, `lineNote` and `ph`.** The server's `saleVoid`, `prepare["sale.void"]` and the return paths rebuild everything from these stored items.
- **`CartLine`** gains `factor`, `batches`, `pinnedBatchId?`, `discountBp`, `discountSource: 'default'|'customer'|'manual'`, `lineNote` and `ph`.
  - The discount is **recomputed** from `discountBp` on every qty, unit or allocation change.
  - `cart.addProduct` merges on `productId + unit + factor + pinnedBatchId`, regardless of discount.
- **`itemCount` on the receipt** counts whole units per line in the line's own level ("Items: 3" for box + strip + 7 tabs counts the tab line as 1 line). Reports use base units.

### 8.3 Keyboard (Phase 1: minimal)
| Key | Action |
|---|---|
| `F2` or `/` | Search |
| `↑ ↓ Enter` | Pick a result; adds 1 of the default level |
| `Alt+U` | Cycle the unit |
| `Alt+B` | Choose the batch |
| `F9` | Hold the bill |
| `Ctrl+Enter` / `F12` | Complete the sale |
| `Esc` | Close / clear |

More keys come with their features: `Alt+A` alternatives and `F8` Rx in Phase 2, after checking with pilots that staff actually use the keyboard. On mobile the same actions are chips and long-press.

### 8.4 Discounts (never above MRP)
- **`pharmacy.policy`** setting, validated by `SETTING_SCHEMAS`:
  ```ts
  {
    defaultDiscountBp: 0,           // Phase 1
    receiptShowBatch: true,         // Phase 1 (58 mm forces off)
    // rounding is NOT here: it lives only in `store.cashRounding` (§13.2), shipped in 1A
    cashierMaxDiscountBp: 1000,     // Phase 2
    companyMaxDiscountBp: {},       // Phase 2: { [companyId]: bp }
    rx: { antibiotic: 'record', psychotropic: 'record', narcotic: 'require' }, // Phase 2: 'record'|'ask'|'require'
    receiptSignatureLine: true,     // Phase 2, antibiotic bills only (Q6)
  }
  ```
- **Fixed in code, not settings:** near-expiry 90 days, short expiry at purchase 180 days, the "company return" window 90 days, and the return-window warning at 7 days.
- **Default discount:**
  - Applied per line as `discountBp`, limited by the product's `maxDiscountBp` (0 = none) and, from Phase 2, by the company cap.
  - The bill "% ছাড়" button applies the % to **eligible lines only**, each capped at its own maximum.
  - The 58 mm receipt prints a single "ছাড় ১০% : ৳৫২" line.
- **Customer `discountBp`** (Phase 2) is set by an owner or manager. It replaces the shop default for that customer and is **policy, not a cashier discount**. It covers regular customers, village doctors and other pharmacies.
- **Cashier cap (Phase 2):**
  - allowed bp = max(cashierMax, defaultDiscountBp, customer bp at op time)
  - check: Σ(line discount + priceCut) + bill discount ≤ `divRound(Σ lineGross × allowed, 10000)` + number of lines
  - **Device:** the cap is enforced, and going above it shows "ম্যানেজারের পিন লাগবে" (manager PIN needed), which uses the existing PIN switch.
  - **Online prepare:** rejects. **Pushed offline:** flagged `capExceeded`.
- **Clearance discount (Phase 4):** a manager sets a time-limited %, per batch, for near-expiry stock. Cashiers apply it without a PIN.
- **Below-cost warning:** red "লসে বিক্রি" (selling at a loss), shown only to roles with `purchasePrice.view`.
- **Rounding** (`store.cashRounding` override of the currency's `cashStep`):
  - `cashRounding(amount, step, mode)` / `roundingFor(…, mode)`. For pharmacy the step is 100 and the mode is `nearestCapped`.
  - **Server:** recomputes the expected rounding and **flags** `roundingMismatch` (it does not reject). Positive rounding is allowed only when the rounded total ≤ Σ list amounts.
  - Retail behaviour is unchanged.

### 8.5 Prescriptions, without slowing OTC
- **Each line knows its `ph.rx`.** OTC, `rx` and `unknown` never prompt.
- **Antibiotics (default `record`):**
  - **No prompt.** The antibiotic register is built automatically from sale lines with `ph.rx = 'antibiotic'`: date, invoice, medicine, batch, qty, seller.
  - The cart has an **optional inline "রোগী / ডাক্তার" field** (patient / doctor). When filled it goes into `rx`.
  - A shop can opt in to `ask` (a sheet at Complete with "প্রেসক্রিপশন নেই" + reason chips, 2 taps) or to `require`.
- **Psychotropic** (benzodiazepines, zolpidem, phenobarbital, tramadol, as confirmed by the Q4 review):
  - Default `record`: the sheet asks for patient, doctor and reg. no., but they can be skipped.
  - **Rx reuse = a warning** with a "মাসিক / রিপিট প্রেসক্রিপশন" (monthly / repeat Rx) chip. It never blocks.
- **Narcotic** (morphine, pethidine, fentanyl and similar):
  - `require`: doctor name, reg. no. and patient are mandatory, **and** `pharmacy.profile.dncLicenceNo` must be set. Otherwise the sale is blocked on the device and in online prepare: "নারকোটিক্স লাইসেন্স ছাড়া বিক্রি করা যাবে না" (cannot sell without a narcotics licence).
  - **One purchase per Rx (NCA s.12(2)):** the device checks its local `rxRecords` using a normalised key (NFKC, Bangla digits to ASCII, lower-case, collapsed spaces) of doctor reg + patient + Rx date + Rx no. A match blocks. Across offline devices the server can only flag `rxReused`.
- **Course note:** every antibiotic line prints "সম্পূর্ণ কোর্স শেষ করুন" (complete the full course). There is **no quantity heuristic**. An optional per-product `courseQty` can warn below it (Phase 2).
- **Rx records:**
  - Saved inside `sale.create` as `rx` → `rxRecords/${saleId}:rx` (N14).
  - The server writes the record whenever `rx` is present, regardless of the current `businessType`.
  - Rx **serials are computed at print or export time** (createdAt, then id order). Nothing is stored, because several offline devices cannot share a running serial.
- **Privacy:** rxRecords are pulled only by devices whose signed-in role has `report.view`. Cashier devices get the records with the patient fields stripped. The online `shape()` does the same.

### 8.6 Receipt (pharmacy)
- **There are three renderers:** `src/lib/print/receipt-model.ts` (print), `src/components/pos/receipt.tsx` (on screen) and `src/components/pos/share-receipt-button.tsx` (WhatsApp text). All three consume one pure block from `src/features/pharmacy/core/receipt.ts`.
- **Header:** shop name and address, **ড্রাগ লাইসেন্স নং** (drug licence no.), pharmacist name, PCB reg. no. and grade, phone, and BIN when set.
- **Per line:**
  - `Napa 500 mg Tab` / `2 পাতা × ১২.০০ = ২৪.০০`
  - When `receiptShowBatch` is on, a second line `ব্যাচ BX2307A · মেয়াদ ০৭/২৭`.
  - Loose lines show the unit price. Substitutions show `(Napa-র বদলে)`.
  - **58 mm paper:** the name gets at most 2 lines then an ellipsis, and the batch line is off. Long words are broken with `Intl.Segmenter` graphemes, so Bangla conjuncts are not split.
  - **Digits in batch no., barcodes, licence, DAR and BMDC numbers are never localised.** Prices, qty and dates follow the locale.
- **Footer:**
  - "সকল মূল্য ভ্যাটসহ" (all prices include VAT)
  - seller, date and time
  - "আপনি সাশ্রয় করেছেন ৳…" (you saved ৳…)
  - on antibiotic bills: "সম্পূর্ণ কোর্স শেষ করুন" and, if `receiptSignatureLine` is on, a signature line
  - the patient name when an Rx was captured

### 8.7 Customer dues, repeat bill, exchange
- **Baki** is unchanged. A patient can buy part of a course on credit.
- **"আগের মতো দিন" (repeat the last bill), Phase 2:** from a customer or a sale, "repeat" creates a new cart from that sale's lines at **current** prices with a fresh FEFO allocation. It serves chronic patients (diabetes, blood pressure) who come back every month.
- **Exchange, Phase 4:** a return and a new sale created together and linked by `exchangeOf`. The counter shows the net difference once. The money maths stays the same.

---

## 9. Returns and write-offs

### 9.1 Customer returns (`saleReturn.create`, permission `sale.void`: owner and manager)
- **Return lines carry `qtyBase`** (milli base units), the only quantity that is validated or refunded, plus `factor` (the level the person typed) and `batches[]`.
  - Validation is per `(itemIndex, batchId)`: returned base ≤ allocated base − already returned base.
  - Example: 1 strip sold, 4 tabs returned → `qtyBase: 4000`.
- **Base units in `src/lib/refund.ts`.** `returnedQuantities`, `isFullyReturned`, `returnedOf` and `refundAmounts` move to base units.
  - **`refundFor` is kept** (its cumulative rounding already sums exactly to `net`), called with `itemBase = qty × factor`.
  - `lineNets` folds `sale.rounding` of **either sign** into the lines (negative as extra discount, positive as an extra charge, shared by the same cumulative rounding), so a full return refunds exactly the amount paid. `refund.ts` has no rounding handling today; this is new.
  - Example: a bill of ৳144.08 paid as ৳144 refunds ৳144.
- **Which batch:** the sale's allocation. If the line drew on several, the default is the one with the latest expiry, and the user can change it. `resolveBatchId` follows merges.
- **Restock is per line.** A new `restock` flag and `discardReason?` per line; older payloads default from the return-level flag.

| What comes back | Default |
|---|---|
| Whole strips or boxes, or cut blister pieces with intact pockets (sold level ≤ what is returned, whole units) | Restock to the batch |
| Toggle "ব্লিস্টার খোলা / নষ্ট" (blister opened / damaged) | Not restocked |
| Opened bottle or tube | Not restocked |
| `coldChain` items | Not restocked |
| Expired batch | Goes to its quarantine twin |

- **A line that is not restocked writes no movement.** It records `discardReason` for the expiry/damage register. This matches today: a return without restock writes no movement, so nothing is subtracted twice.
- **Return window:** a warning after 7 days. The permission is already manager-level.
- **Invoice-less return** (bought elsewhere): refused by default. A manager can make one at the current batch cost; it is never restocked and is audited (Phase 4).
- **Refunds** go out as cash, against baki or as store credit, using the existing settlement.

### 9.2 Voids
- `saleVoid` already refuses sales that have returns (`HAS_RETURNS`).
- Void movements are written **per stored allocation** as `${saleId}:vm${i}.${k}`, with `−alloc.qty` and the batch id. Both handlers build the payload `lines: [{productId, batchId, qty /*base*/}]` from the stored items, so `entityIds` include the batch ids.
- **`return.void`:** the `stock` entries gain `batchId`. `prepare["return.void"]` rebuilds them from the stored return's line batches, and `overlayReturnVoid` applies them to the batches.
- **`purchase.void`** after part of the batch has been sold:
  - The device warns "২০ ট্যাব বিক্রি হয়ে গেছে — বাকিটা ফেরত দিন?" (20 tabs already sold — return the rest?) and suggests a purchase return.
  - If the user voids anyway, the server accepts. The batch goes negative and shows in stock problems, and its cost is reversed through `costDelta`.

### 9.3 Company (expiry) returns: "কোম্পানি ফেরত" (Phase 4)
- **`purchaseReturn.create` is extended:**
  - `purchaseId` becomes optional.
  - Lines get `batchId`, `factor`, `qtyBase` and `reason` (`expired | near_expiry | damaged | recall | wrong_item`).
  - New fields `repName` and `slipNo`.
  - A new settlement option **`later`**: stock leaves on create (movement type `purchase_return`, with `batchId` and `costDelta`), with no money yet.
- **Before the rep collects the goods,** they sit in quarantine twins. That is the "pending" state.
- **`purchaseReturn.settle {id, returnId, credited, cashBack, method?, writeOff, replacementPurchaseId?}`**
  - Create-only. Stored in the `returns` collection as `type:'settlement'`.
  - `credited` writes a supplier ledger entry `${id}:l`.
  - `cashBack` is **cash in**, which `src/reports/cash.ts`, `cash-local.ts` and `src/server/cash.ts` must read, with a parity test.
  - Uses the existing `resolveSplit` / `returnSplit` maths.
- **Replacement:** a linked purchase `${settleId}:pu` with its movements `${settleId}:pu:m${i}`.
  - Its lines are `freeQty` with `landedValue`. The claim value is spread over the replacement lines by TP, so batch cost is right and no supplier due is created.
  - It can be different products or quantities.
- **Status is derived:** open until Σ settled (credited + cash + replacement + writeOff) ≥ value. Nothing is mutated.
- **Voiding** a return that has active settlements is refused with `HAS_SETTLEMENTS`.
- **Grouped by manufacturer.** The core `Supplier` gains `companyIds?: string[]`, mapping a supplier record ("Square depot") to catalog companies.
  - The builder groups claimable batches by the product's **manufacturer company** and picks the supplier mapped to it, falling back to `batch.supplierId`.
  - Unmapped companies show as "কোম্পানি ঠিক করুন" (set the company).
- **The builder** lists expired batches and batches within 90 days of expiry. Quantities are suggested in whole strips, `floor(max(0, qty)/strip)`. The person can edit them, and the device refuses more than the batch holds without a manager confirm.
- **Report "আটকে থাকা টাকা"** (money stuck in returns): grouped by company and by age.

### 9.4 Damage, loss and write-offs
- `stock.adjust` gains `id` (its op root), `batchId` and `reason`. The movement id becomes `${id}:m0`; older payloads keep their `movementId`.
- **Movement types:** keep the existing `damage`, `adjustment` and `correction`. Add `transfer`, `rebase_out`, `rebase_in` and `opening` (which exists already).
- **Write-off reasons** go in the free-text `reason` code (`expired`, `damaged`, `lost`, `theft`, `own_use`, `sample_given`). Labels go in i18n and in the stock-card mapping in `src/reports/movements.ts`.
- **Value** is at batch average cost.
- **An expired batch can only leave stock** through a company return or a write-off.

### 9.5 Expiry check and stock count
- **Weekly "মেয়াদ চেক" (expiry check), Phase 1B.** The Expiry screen lists every batch due within 90 days, plus expired ones, with a "চেক করুন" (check) row.
  - Staff enter what is actually on the shelf, in any level.
  - The difference is written as **delta** adjustments **between batches of the same product**: a `batch.transfer` when the total matches, otherwise a `correction`.
  - This corrects the **drift that FEFO bookkeeping causes**: cashiers pick whatever strip is in front, so the per-batch figures are "expected on shelf", and reports say so.
- **Full batch-wise count (Phase 4):**
  - A filter (shelf, company or all) → products → batches with the expected qty. Counts are entered in any level.
  - `stock.count` writes deltas from `asOfSyncSeq`.
  - **Requires:** online, an empty outbox and a pull less than 2 minutes old. The server lists devices whose last push is older than 30 minutes ("এই ডিভাইসগুলোর বিক্রি এখনো আসেনি", these devices' sales have not arrived yet).
  - A second count of the same batch within 24 h is flagged for review.
  - An unknown batch found on the shelf is created. A missing one is counted as 0.

### 9.6 Batch maintenance
- **`batch.update`**, audited:
  - status: quarantine ↔ active, recalled
  - note
  - MRP down, by manager+
  - MRP up, owner-only with a reason. Exception: a manager may raise it within 24 h of the purchase that created the batch, with a reason (fixing a typo when the owner is away)
  - mfg date
- `batchNo` and the expiry month **cannot be edited** (§6.1).
- **`batch.transfer {id, productId, fromBatchId|null, toBatchId|null, newBatch?, qty}`** writes movements `${id}:out` and `${id}:in` with `costDelta` on both sides.
- **`batch.merge`** = transfer of the whole quantity, plus `merged` status on the source.
- **Product merge is cut.** Instead, "hide + transfer remaining stock" uses `product.rebase` with factor 1.

---

## 10. Reports
- Pharmacy reports live in the pharmacy feature and are lazy-loaded.
- They read local Dexie in offline mode and the server in online mode, with a parity test per report.
- Export as print, A4 PDF or CSV.
- **Quantities are in base units:** `summarize` and the server `reports.ts` pipeline use `$multiply` by `$ifNull:['$items.factor',1]`.
- **Negative batches** are clamped to 0 in the value totals, with a footnote.

| Report | Phase | Content |
|---|---|---|
| **মেয়াদ (Expiry) by month** | 1B | Batches per month for the next 12 months plus "already expired" plus "মেয়াদ অজানা" (unbatched pool). Qty in strips, value at cost and at MRP, company. |
| Stock problems | 1B | Negative batches or pool, stubs, `mrpMismatch` |
| Exceptions (owner) | 1B | `sale.flags`, `batch.expiryCorrected`, MRP raises |
| Stock value | 1B | At batch cost and at batch MRP. Expired and quarantined shown separately. |
| Purchase register | 2 | Date, supplier, invoice, product, manufacturer, batch, expiry, qty (+free), TP, MRP |
| **Antibiotic register** | 2 | Serial (computed), date, invoice, patient/doctor if given, medicine, batch, qty, seller |
| Dispensing (Rx) register | 2 | Every sale with an Rx captured |
| **Controlled register** | 2 | Per product, from **all** its movements (purchase, sale, return, void, write-off, transfer, count), labelled by type, with a running balance. A voided sale is struck through, keeps its serial and releases its Rx. |
| Profit by company / product | 2 | Revenue, discount, COGS (batch cost), margin; needs `profit.view` |
| Reorder / today's order | 3 | §7.6 |
| Company returns, money stuck | 4 | §9.3 |
| Expired / damaged register | 4 | Write-offs, discards, company returns with reasons and values. Includes a printable **"মেয়াদ শেষ — কোম্পানি ফেরতের জন্য আলাদা রাখা"** (expired — set aside for company return) list for inspections. |
| Turnover vs VAT lines, "not in catalog" review | 5 | Information only |

**Dashboard cards (pharmacy):**
- "৩০ দিনে মেয়াদ শেষ: ১২টি ব্যাচ, ৳৪,৩২০" (expiring in 30 days)
- "মেয়াদ শেষ স্টকে আছে: ৩" (expired stock on the shelf)
- "স্টকে সমস্যা: ২" (stock problems)
- "শুরুর স্টক বাকি: ৪১২" (opening stock still to enter)
- "ব্যতিক্রম: ১" (exceptions)
- the licence countdown
- the weekly "এই সপ্তাহের মেয়াদ চেক" (this week's expiry check) reminder

---

## 11. Compliance checklist (Bangladesh)
The app keeps records and helps; it does not give legal advice. Penalty amounts come from press reports and have not been checked against the Act's Schedule. "Device" means blocked on the device and in online prepare, and **audited when an offline push arrives** (N10).

| Requirement (source) | App behaviour | Level |
|---|---|---|
| No sale of expired drugs (DCA 2023 s.40) | FEFO skips them; a pinned expired batch is refused; all-expired stock blocks; clock checks; server flag | **Device-enforced** |
| No sale above the fixed price / MRP (s.30, DNCRP) | floor level prices; lowest MRP per line; rounding capped; no override | **Enforced** (the device can't, and the server rejects only self-contradicting payloads) |
| Banned / recalled (s.22, s.26, s.40) | Catalog status blocks the sale, or only the recalled batch keys | Device-enforced |
| No physician samples or government supply (s.40) | Purchase help note; write-off reason `sample_given` only for giving away | Advisory |
| Narcotics need a DNC licence; one purchase per Rx (NCA 2018 s.9, s.12) | `require`: licence plus Rx; reuse blocked on the device, flagged across devices | Device-enforced |
| Psychotropics / precursors | Record patient and doctor (can be skipped); reuse warning | Recorded |
| Antibiotics only on prescription (s.40, DGDA Nov 2025) | Automatic register from sale lines; optional patient/doctor; shop can choose `ask` / `require` | Recorded / configurable |
| Antibiotic register and cash memo (DGDA Nov 2025) | Automatic register; receipt with date, seller and "complete the course"; signature line on by default (Q6) | Recorded |
| OTC list (39 items) | Seeded `otc`; never prompts | Recorded |
| VAT included in MRP | Inclusive tax; no VAT added; "VAT included" note; BDT only | **Enforced (default)** |
| Purchase records with batch, expiry and manufacturer, kept ≥ 2 years (Model Pharmacy) | Purchase register; nothing is ever deleted automatically; shop export includes everything | Recorded |
| Expired stock recorded, segregated and labelled (DGDA weekly check) | Quarantine twins; expiry register; weekly check card; printable segregation list | Recorded + reminder |
| Licence valid 2 years, renew 90 days before (s.15) | `pharmacy.profile` expiry; alerts at 90/60/30/7 days | Reminder |
| Pharmacist supervision; staff changes reported within 7 days (s.45, s.46) | Pharmacist list with from/to dates; a change shows "৭ দিনের মধ্যে DGDA-কে জানান" (tell DGDA within 7 days) | Recorded + reminder |
| Licence and pharmacist on the memo | Receipt header | Recorded |
| Unregistered medicines (s.22) | "তালিকায় নেই" tag and review list; never blocked | Flagged |
| Model Pharmacy (under-12, injections, temperature) | `accreditation: 'none'\|'model_pharmacy'\|'model_medicine_shop'` stored; warnings and temperature log on the ideas list | Not in scope |
| Mushak 6.3, online-sale licence, CCTV, DGDA reporting, QR | Not in scope | — |

---

## 12. Edge-case catalogue

| # | Case | Rule in the app | Where |
|---|---|---|---|
| 1 | Box, strip and loose from one product | Chips for every level; stock in base units; delta = `stockQty` | `packs.ts`, `cart.ts` |
| 2 | Strip partly cut | Nothing stored; per-batch breakdown "৮ পাতা + ১০ খুচরা" | `formatPackQty` |
| 3 | Box size changes (50×10 → 51×10) | Product box level edited; each batch keeps its own `boxBase`; old boxes sell at their own size and price | batch, POS |
| 4 | Strip size changes (10 → 14) | New product (same catalogId allowed); name shows "(14's)" | purchase form, §4.6 |
| 5 | MRP doesn't divide (455/30) | `floor(mrp×base/mrpPer)` | `levelPrice` |
| 6 | Rounding would exceed MRP | `nearestCapped` (example J) | `cashRounding` |
| 7 | FEFO needs two batches | One line, two allocations; receipt lists both | `allocateCart` |
| 8 | Batches with different MRPs | Price = lowest sellable level price; no split; pin to charge a specific batch | §5.3 |
| 9 | MRP rises, old stock on hand | Old batches keep their MRP; positive pool converted to "পুরনো স্টক" at the old MRP | N4, N12 |
| 10 | Government cuts MRP | Lowest-price rule protects at once; banner to lower old batch MRPs | §5.4 K |
| 11 | Expired batch at the counter | Hard block, no override | §6.4 |
| 12 | All remaining stock expired or quarantined | Line blocked; never falls into the pool | §6.3 step 4 |
| 13 | Month-only expiry | Last day of the month; sellable through 23:59 store tz | `expiry.ts` |
| 14 | Expiry today | Sellable until 23:59:59 store tz | §6.4 |
| 15 | Device clock or tz wrong | Store tz + `clockOffsetMs`; skew > 24 h refuses batch sales; server flags | §6.4 |
| 16 | POS tab open past midnight | `todayYmd` recomputed at each allocation and at Complete | `allocateCart` |
| 17 | Held cart across an MRP cut, quarantine or policy change | Re-allocated and re-priced at Complete; increases need a confirm | `use-complete-sale.ts` |
| 18 | Two devices oversell offline | Accepted; batch goes negative; stock problems → transfer or check | §6.7 |
| 19 | Same product on several cart lines | Cart-wide allocation | `allocateCart` |
| 20 | Box line, no single batch holds a box | Split at the largest divisible level; notice | §6.3 |
| 21 | Line needs more than 20 batches | Device splits the line | §8.2 |
| 22 | Payload Σ allocations ≠ qty×factor | Remainder goes to the pool, flagged | §6.6 |
| 23 | Legacy stock without batches | Pool sells first; "মেয়াদ অজানা" in reports; opening grid splits it | N12 |
| 24 | Selling a catalog item not yet stocked | `quickAdd`; uncounted; pool goes negative; netted at first stock entry | §4.6, §6.7 |
| 25 | Bonus 10+1 | `freeQty`; due only for paid units; cost spread over paid + free | §7.1 |
| 26 | Line entirely free | qty 0, freeQty > 0, cost 0; `purchasePrice` not updated | refine |
| 27 | Cross-product bonus | `bonusForLine`, optional cost transfer | §7.1 |
| 28 | VAT or transport on the invoice | `extraCost` spread by value (by qty if the value is 0) | `purchase-math.ts` |
| 29 | TP + VAT, or MRP − commission invoices | TP input modes | §7.3 |
| 30 | Buy boxes, sell tablets | Average cost per base unit; integer-safe | §6.1 |
| 31 | Same batch topped up at a different TP | Average within the batch | `$inc` cost |
| 32 | Same batch topped up at a different MRP | Lower applied with audit; higher flagged for the owner | `upsertBatch` |
| 33 | Same batch no., different expiry | Prompt on the existing batch; one identity | N6 |
| 34 | Invoice without a batch no. | Key `NB:YYYY-MM`; merges by expiry month | N6 |
| 35 | GS1 day vs manual MM/YY | Identity by key (batch no. or month); day is an attribute | N6 |
| 36 | Batch no. typo, Bangla digits | NFKC + digit normalisation; did-you-mean; correction = new batch + transfer + `mergedInto` | §6.1 |
| 37 | Same batch on two devices offline | Same id; quantities and cost `$inc` together | N6 |
| 38 | Sale references an unknown batch | Stub from the allocation fields; filled by the later purchase | §6.6 |
| 39 | Batch id of another product or store | Allocation goes to the pool and is audited; 11000 never causes a retry | §6.6 |
| 40 | Typo MRP at purchase (45 vs 455) | >20% difference needs a confirm; manager can raise within 24 h | §7.4, §9.6 |
| 41 | Supplier delivers expired or short-dated stock | Expired is refused (create a company return); <180 days is amber | §7.4 |
| 42 | Purchase void after partial sale | Warning; accepted; batch negative; cost reversed | §9.2 |
| 43 | Customer returns a sealed strip | Restock to the original batch; `refundFor` in base units | §9.1 |
| 44 | Returns loose tablets from a strip line | `qtyBase`; refund pro-rata; restock unless "blister opened" | §9.1 |
| 45 | Partial return of a two-batch line | Per-allocation tracking; default to the latest expiry | §9.1 |
| 46 | Full return of a rounded bill (up or down) | Rounding of either sign folded into `lineNets`; refunds exactly what was paid | `refund.ts` |
| 47 | Return to a merged or quarantined batch | `resolveBatchId`; quarantined stays quarantined | §6.1 |
| 48 | Cold-chain return | Not restocked | §9.1 |
| 49 | Return without an invoice | Manager only; never restocked; audited | §9.1 |
| 50 | Exchange | Return + sale linked by `exchangeOf` | §8.7 |
| 51 | Void of a batched sale | Per stored allocation `:vm${i}.${k}` | §9.2 |
| 52 | Void a return | `return.void` stock gains `batchId` | §9.2 |
| 53 | Expired goods to company, credit later | Return with `later`; settle credit | §9.3 |
| 54 | Company replaces with other products | Replacement purchase; value spread by TP | §9.3 |
| 55 | Company credits at TP, not cost | Settlement amount editable; difference shows as loss | §9.3 |
| 56 | Company refuses | `writeOff` settlement | §9.3 |
| 57 | Expiries go to the manufacturer's rep, not the wholesaler | Group by manufacturer; `supplier.companyIds` | §9.3 |
| 58 | Company takes only whole strips | Builder suggests floor strips; quantities editable | §9.3 |
| 59 | Company return on a negative or short batch | Suggestion clamped; over-quantity needs a manager | §9.3 |
| 60 | Damaged strip | `stock.adjust` with reason and batch | §9.4 |
| 61 | Part of a batch quarantined | Twin batch `:q` | §6.1 |
| 62 | FEFO drift from physical picking | Weekly expiry check; reports say "expected" | §9.5 |
| 63 | Count while others sell | Online + empty outbox + fresh pull; deltas | §9.5 |
| 64 | Liquids and creams whole only | No packs | §5.4 F |
| 65 | Loose ampoules | Box level 5 | §5.4 G |
| 66 | No batch needed (surgical, cosmetics) | `trackBatch:false` | §6.5 |
| 67 | No expiry printed | Sentinel `9999-12-31`; FEFO last | §6.1 |
| 68 | Services (injection push, BP check) | `kind:'service'`; no stock, no MRP check | §5.3 |
| 69 | Box EAN vs strip EAN | `PackLevel.barcode` → factor | §8.1 |
| 70 | Two products share a barcode | Picker | §8.1 |
| 71 | Catalog renames or repacks a stocked item | Badges; strip-size change → new product | §4.7 |
| 72 | Catalog bans or recalls | Block; batch-level recall when keys are given; owner "reviewed" override | §4.7 |
| 73 | Catalog row retired or merged | Kept on the device while referenced; compact keys survive | §4.4 |
| 74 | Catalog reclassifies (e.g. tramadol) | rx read live; the stricter class wins; registers use sale snapshots | §4.7 |
| 75 | Medicine missing from the catalog | Custom; "তালিকায় নেই" | §4.7 |
| 76 | Antibiotic sale, no Rx | Recorded in the register automatically; no prompt by default | §8.5 |
| 77 | Narcotic without a DNC licence | Blocked (device/online), flagged when pushed | §8.5 |
| 78 | Narcotic Rx reused, two offline devices | Device blocks locally; server flags `rxReused` | §8.5 |
| 79 | Psychotropic monthly refill | Warning with a repeat chip; no block | §8.5 |
| 80 | Short antibiotic course for money | Allowed; course note printed | §8.5 |
| 81 | Default discount on insulin or baby food | `maxDiscountBp: 0` on the product | §8.4 |
| 82 | Customer at 12% while the cashier cap is 10% | Customer bp counts as policy and is exempt | §8.4 |
| 83 | Discount above the cashier cap | Device asks for a PIN; flagged when pushed | §8.4 |
| 84 | Qty changed after the default discount | Discount recomputed from bp | §8.2 |
| 85 | Price typed above MRP | Field max = level price; the server rejects only self-contradicting payloads | §6.6 |
| 86 | MRP lowered on B while A sells offline | A's sale accepted, `staleMrp` flagged | N10 |
| 87 | Selling below cost | Red warning (manager+) | §8.4 |
| 88 | Fractional qty at a level | Refused; hint "১ পাতা ৫ ট্যাব" | §5.5 |
| 89 | Shop edits tab decimals | Refused by `unit.save` | §5.1 |
| 90 | Changing the base unit of a product with history | Refused; `product.rebase` | §5.6 |
| 91 | Retail ↔ pharmacy switch | Core batch rules persist; pharmacy screens hidden; no data loss | §3.3 |
| 92 | Pharmacy in EUR or tax-exclusive | Switch refused | §3.1 |
| 93 | Old app pushes a sale without batches | Accepted as unbatched; v1 schema mapping | N20 |
| 94 | Server rolled back after v2 payloads | Documented: coordinated client rollback | §16 |
| 95 | Rejected or discarded op that touched batches | Undo reverses batch qty and cost; phantom local batches deleted | §14.3 |
| 96 | Rx records on cashier devices | Patient fields stripped | §8.5 |
| 97 | Catalog still downloading | Shop search plus banner | §8.1 |
| 98 | Catalog search starting with a number | Use the most selective token | §4.5 |
| 99 | Chronic patient repeat | "আগের মতো দিন" | §8.7 |
| 100 | Special order with an advance | Short-list row + customer deposit | §7.6 |
| 101 | Near-expiry clearance while the owner is away | Manager per-batch clearance % | §8.4 |
| 102 | Same owner on both hosts | Two device registrations; documented | §3.4 |
| 103 | Product deleted while batches hold stock or open returns | Delete refused; hide allowed | `product.delete` guard |
| 104 | Inspection finds expired stock | Printable segregation list with quarantine date | §10 |
| 105 | Wholesale at TP to another pharmacy or clinic | Allowed (below MRP); customer bp | §8.4 |

---

## 13. Data model

### 13.1 Core vs pharmacy-only
| Area | Core (all shops) | Pharmacy-only |
|---|---|---|
| Products | `packs`, `mrp/mrpPer`, `trackBatch`, `aliases`, `maxDiscountBp`, `stockStatus`, `replacedBy`, `kind:'service'` | `pharmacyProducts` (`${productId}:ph`) |
| Batches | `batches`; `StockMovement.batchId`, `costDelta`, `reason` | — |
| Lines | sale/purchase/return `factor`, `batches`, `priceRef`, `lineNote`, `qtyBase`; purchase `freeQty`, batch fields, `landedValue`; purchase `extraCost`, `dueDate`, `poolToBatch` | sale line `ph`; sale `rx` block |
| Returns | purchase return `later` + settlements; return line `restock`, `discardReason` | — |
| Parties | `supplier.companyIds`, customer `discountBp` | — |
| Records | `sale.flags` | `rxRecords`, `shortList` |
| Settings | `store.businessType`, `store.cashRounding` | `pharmacy.profile`, `pharmacy.policy` |
| Catalog | — | global server collections + device DB |

### 13.2 New and changed types
```ts
interface PharmacyProduct {
  id: string;                 // `${productId}:ph` — never equal to productId (outbox entityIds are collection-agnostic)
  productId: string; storeId: string;
  catalogId: string | null; genericIds?: string[]; companyId?: string; formId?: string;
  generic?: string; strength?: string; form?: string; company?: string;  // custom or overridden only
  rxClass?: 'otc'|'rx'|'antibiotic'|'psychotropic'|'narcotic'|'unknown'; // only stricter than catalog
  coldChain?: boolean; system?: string; shelf?: string; courseQty?: number;
  review?: boolean;           // quick-added by a cashier
  overrides: string[]; catalogSeenV?: number;
  fieldVersions; version; syncSeq; createdAt; updatedAt;
}
interface RxRecord {
  id: string;                 // `${saleId}:rx`
  storeId; saleId; invoiceNo;
  kinds: ('antibiotic'|'psychotropic'|'narcotic'|'rx')[];
  patient: { name: string; age?: number; phone?: string };
  doctor: { name: string; regNo?: string; qualification?: string };
  rxDate?: string; rxRef?: string; rxKey?: string;   // normalised reuse key
  noRxReason?: string | null; repeat?: boolean;
  lines: { itemIndex: number; productId; productName; batchIds: string[]; qtyBase: number }[];
  flags?: string[]; voided?: boolean; createdBy; createdAt; version; syncSeq;
}
interface ShortListItem { id; storeId; productId?: string|null; catalogId?: string|null; name; qtyText;
  customerId?: string|null; customerPhone?: string; advance?: number; status: 'open'|'ordered'|'done';
  companyId?: string|null; createdBy; createdAt; updatedAt; version; syncSeq; }
interface Supplier { /* + */ companyIds?: string[]; tpMode?: 'tp'|'tpVat'|'mrpLess'; vatBp?: number; commissionBp?: number }
interface Customer { /* + */ discountBp?: number }
interface Sale { /* + */ flags?: string[] }
// settings
'store.businessType': 'retail' | 'pharmacy'
'store.cashRounding': { mode: 'nearest'|'nearestCapped'|'down'|'none'; step: number }
'pharmacy.profile': { drugLicenceNo; drugLicenceExpiry; tradeLicenceNo?; dncLicenceNo?; dncLicenceExpiry?; binNo?;
  accreditation: 'none'|'model_pharmacy'|'model_medicine_shop';
  pharmacists: { name; regNo; grade: 'A'|'B'|'C'; from: string; to?: string|null }[] }
'pharmacy.policy': { /* §8.4 */ }
```

### 13.3 Indexes
**Mongo** (`ensureSyncIndexes`, run with `pnpm db:indexes`):

| Collection | Indexes |
|---|---|
| `batches` | `{storeId:1, syncSeq:1}`, `{storeId:1, productId:1, expiry:1}`, `{storeId:1, expiry:1}`, `{storeId:1, batchKey:1}` (recall lookup), partial `{storeId:1, qty:1}` where `qty < 0` |
| `stockMovements` | `{storeId:1, batchId:1, createdAt:1}` partial on `batchId` existing |
| `pharmacyProducts` | `{storeId:1, syncSeq:1}`, `{storeId:1, catalogId:1}`, `{storeId:1, productId:1}` |
| `rxRecords` | `{storeId:1, syncSeq:1}`, `{storeId:1, createdAt:-1}`, `{storeId:1, rxKey:1}` |
| `shortList` | `{storeId:1, syncSeq:1}`, `{storeId:1, status:1}` |
| Catalog | `{v:1}`, `{'dar.no':1}`, `{status:1}` |

**Dexie v8** (`src/db/local/db.ts`, add only; v7 is the current version):
```ts
this.version(8).stores({
  batches: "id, productId, status, syncSeq",          // no expiry index: query by productId, sort in memory
  stockMovements: "<existing>, batchId",
  pharmacyProducts: "id, productId, catalogId",
  rxRecords: "id, saleId, createdAt, rxKey",
  shortList: "id, status, createdAt",
});
// no global cursor reset (§14.5)
```

### 13.4 Collections, pull and privacy
- **Add** `batches`, `pharmacyProducts`, `rxRecords` and `shortList` to `SYNC_COLLECTIONS`. Also add them to:
  - `SHOP_COLLECTIONS` (`src/server/shop-export.ts`)
  - the list in `tenant-isolation.test.ts`
  - `RESOURCES` / `listParamsSchemas` (`src/data/spec.ts`), with `batches` filterable by `productId` and expiry range
  - `src/data/local.ts`, `src/server/data/service.ts` and `buildFilter`
  - `cache-sync.ts`
  - `clearShopData` and `mode-switch.ts` pick them up automatically from the list
- **Pull gating** uses **sticky flags** that are never unset: `stores.usesBatches` and `stores.hasPharmacyData`.
  - Each is set in the same transaction as the first insert into a gated collection.
  - `handlePull` reads them in the `findOne` it already does for the store.
  - Grocery pulls issue no extra queries. **Never gate on `businessType`.**
- **Cost privacy:**
  - `shape()` and `hideCostInChanges` both strip `batches.costTotal/costQty`, sale `items[].unitCost` (as today), purchase-item landed shares, and purchase-return values, for roles without `purchasePrice.view`.
  - On cashier devices in offline mode the cost fields stay in Dexie, as `purchasePrice` does today, and the UI hides them.

### 13.5 Commands
| Command | Collection | Permission | Payload (summary) | Phase |
|---|---|---|---|---|
| `product.create` / `product.update` (changed) | products | product.create / product.edit | + `packs`, `mrp`, `trackBatch`, `aliases`, `maxDiscountBp`, `kind` (added to `shape`); unit change refused after the first movement | 1A |
| `product.rebase` (new) | products | product.edit | `{id, fromId, newProduct, factor}` → `rebase_out` / `rebase_in` | 1C |
| `stock.adjust` (changed) | products | stock.adjust | + `id` root, `batchId`, `reason`, `newBatch?` | 1B |
| `stock.opening` (new) | products | product.create | `{id, lines:[{productId, factor, qty, batchNo, expiry, mrp, mrpPer, unitCost?}]}` | 1B |
| `batch.update` (new) | batches | stock.adjust (MRP up: settings.manage) | `{batchId, changes:{mrp?, mrpPer?, status?, note?, mfgDate?}, reason}` | 1B |
| `batch.transfer` (new) | batches | stock.adjust; **settings.manage (owner) when the target expires later than the source, or the source has expired** (same rule for `stock.adjust` / `stock.opening` with `newBatch`), so a manager cannot extend an expiry (§6.4) | `{id, productId, fromBatchId\|null, toBatchId\|null, newBatch?, qty}` | 1B |
| `batch.merge` (new) | batches | stock.adjust (same expiry rule) | `{id, productId, fromBatchId, toBatchId}` → `${id}:out` / `${id}:in` for the whole qty and cost, source `status:'merged'`, `mergedInto`. In `HAS_EFFECTS` and the overlays | 1B |
| `stock.count` (new) | products | stock.adjust | `{id, asOfSyncSeq, lines:[{batchId\|null, newBatch?, expected, counted}]}` | 4 |
| `sale.create` (changed) | sales | sale.create | lines + `factor`, `batches`, `priceRef`, `lineNote`, `ph`; `rx?`; rounding ≥ −99 | 1A/1B |
| `sale.void` (changed) | sales | sale.void | base units via `factor` (1A); lines `{productId, batchId, qty}` per allocation (1B) | 1A/1B |
| `purchase.create` / `purchase.void` (changed) | purchases | purchase.manage | §7.1 | 1B |
| `saleReturn.create` (changed) | returns | **sale.void** | lines + `qtyBase`, `factor` (1A); `batches`, `restock`, `discardReason` (1B) | 1A/1B |
| `purchaseReturn.create` (changed, part 1) | returns | purchase.manage | lines + `factor`, `qtyBase`, `batchId`; stock and `costDelta` move in base units from the line's batch; value = landed cost per base unit × `qtyBase`. Without this, returning a box line moves the wrong qty and free units fail with `RETURN_TOO_MUCH` (today's handler moves raw `l.qty`, `src/server/commands/purchasing.ts` ~line 801) | **1B** |
| `purchaseReturn.create` (changed, part 2) | returns | purchase.manage | optional `purchaseId`, `reason`, `repName`, `slipNo`, settlement `later` | 4 |
| `purchaseReturn.settle` (new) | returns | purchase.manage | `{id, returnId, credited, cashBack, writeOff, replacement?}` | 4 |
| `purchaseReturn.settleVoid` (new) | returns | purchase.manage | `{settleId, reason}`: writes `${settleId}:vl` (reverses the ledger entry), reverses the cash, voids the linked replacement purchase `${settleId}:pu` under the purchase-void rules. Lets a mis-keyed settlement be fixed (otherwise create-only + `HAS_SETTLEMENTS` would freeze a wrong supplier due) | 4 |
| `return.void` (changed) | returns | sale.void | `stock[].batchId` | 1B |
| `setting.set` (validated) | settings | settings.manage | `SETTING_SCHEMAS` | 1A |
| `medicine.create` / `medicine.update` (pharmacy) | products / pharmacyProducts | product.create / product.edit | `{product, pharmacy}` → entityIds `[productId, ${productId}:ph]` | 1C |
| `medicine.quickAdd` (pharmacy) | products | **sale.create** | catalog item only, MRP and pack, optional shelf qty; `review:true`, `uncounted` | 1C |
| `shortList.add` / `shortList.update` (pharmacy) | shortList | sale.create | — | 3 |

- **Every command** is in `COMMANDS` (with `entityIds` listing **every batch id touched**), `localCommands`, `serverCommands` and `preparePayload`. The compiler enforces that.
- **Each new create-like handler checks its first derived record first** (`${id}:out`, `${id}:m0`, the settlement `_id`) and returns `applied` if it exists. `appliedOps` has a 45-day TTL.

### 13.6 Migration of existing data
- There is no backfill. Missing fields mean `factor 1`, no batches and `trackBatch` off.
- New pharmacy stores start clean, and the opening grid or paste import loads them.
- Retail → pharmacy shops use the wizard (rebase + link + opening).
- `scripts/backfill-search.mjs` is re-run only for products that have `aliases`.

---

## 14. Offline, sync and integrity

1. **Determinism.** Allocation, level prices, rounding, refunds, landed costs and totals are pure functions in `src/lib/{packs,batches,sale-math,purchase-math,refund,expiry}.ts`. They are shared by the device, the server, `prepare` and the overlays.
2. **Movement ids** keep the undo prefix rule:

   | Source | Movement id |
   |---|---|
   | Sale, single allocation | `${saleId}:m${i}` (unchanged for grocery) |
   | Sale, multiple allocations | `${saleId}:m${i}.${k}` |
   | Voids | `:vm${i}` / `:vm${i}.${k}` |
   | Purchase (free qty in the same movement) | `${purchaseId}:m${i}` (`.${k}` for `poolToBatch` conversions) |
   | Opening, adjust | `${id}:m${i}` |
   | Transfer | `${id}:out` / `${id}:in` |
   | Replacement purchase | `${settleId}:pu:m${i}` |
   | Rx record | `${saleId}:rx` |

3. **Undo and overlays cover batches.**
   - `HAS_EFFECTS` in `src/sync/undo.ts` gains: `stock.adjust`, `stock.opening`, `stock.count`, `batch.transfer`, `purchaseReturn.settle`, `medicine.create`, `medicine.quickAdd` and `product.rebase`.
   - `undoLocalEffects` sums `qtyDelta`, `costDelta` and the `costQty` share per `batchId` and reverses all three on `db.batches`. It deletes a local batch only when no `syncSeq` is set, the qty and cost are 0, and no other movement references it.
   - On rejection, `applyPushResults` applies the returned docs for **every** collection, as the "applied" branch already does.
   - `overlay()` takes the collection. `overlayBatch` adds each unconfirmed op's local delta, and every `overlay*` and the server/local handlers use `stockQty()`.
   - `overlayPurchase` sets `purchasePrice` per base unit using `landedCosts` and `extraCost`.
   - **Property test:** replaying the overlay over random op sequences must equal the local handler result.
4. **Base-unit checklist.** Every `qtyByProduct` caller uses `stockQty`. Files:
   - server `sales.ts` and `purchasing.ts`
   - local `src/commands/local/{sales,purchasing,registry}.ts`
   - `src/db/local/apply-server.ts`
   - `src/sync/undo.ts`
   - `src/reports/compute.ts` and `src/server/reports.ts`

   `qtyByProduct` itself becomes factor-aware.
5. **Version gates, no global cursor reset.**
   - `OP_SCHEMA_VERSION = 2`, and the server accepts versions 1 and 2.
   - Reuse the existing `appVersion` + `MIN_APP_VERSION` + 426 `UPGRADE_REQUIRED` in `src/app/api/sync/push/route.ts`. Add `MIN_BATCH_APP_VERSION`, enforced when `usesBatches || hasPharmacyData`. Pull gets the same check via a new `v` param.
   - **Bumping `package.json` `version` (still 0.1.0) is part of the Phase 1A release.**
   - The Dexie v8 upgrade resets the cursor **only if** the cached profile says the store uses batches or pharmacy data. Grocery devices never re-download.
6. **Never reject for policy when an op is pushed (N10).** Rejections are only for payload contradictions. Everything else becomes `sale.flags` plus an audit entry.
7. **Stubs and ids.** `upsertBatch` verifies ids against `ctx.storeId`. Stubs carry the descriptive fields and get them filled later. 11000 on batches is never a retry.
8. **Time.** Expiry uses the store time zone and the clock offset (§6.4). Sales keep both `createdAt` and the receive time (existing).
9. **Transactions.** Catalog imports run in their own Dexie DB.
10. **Rx atomicity.** The Rx is inside `sale.create`, so undo removes `${saleId}:rx` by prefix.
11. **Integrity check: `scripts/verify-stock.mjs` (new in 1B; it does not exist yet).**
    - Checks `product.stock = Σ movements`, `batch.qty = Σ movements(batchId)`, `batch.costTotal = Σ costDelta`, and `costQty` as defined.
    - `--fix` writes a `correction` movement (or bumps through `allocSeq` with `fieldVersions` and audit), so devices pull the fix.
    - Runs in CI against fixtures, and on demand in production.
12. **Request budget.**
    - Grocery sale stays ≤ 11.
    - Pharmacy sale ≤ 13 (+ batch find + batch bulkWrite). Post-`$inc` docs are computed in memory from the pre-read inside the transaction, so there is no read-back. +1 with Rx.
    - Policy comes from `shopGate`.
    - **Add a purchase-budget test** (none exists): ≤ current + 2.
    - Assign batch `syncSeq` before the product's in each handler.
13. **Security.** `actorIsProven` skips proof for cashiers on the assumption that "a cashier can only sell". `medicine.quickAdd` and `shortList.*` widen that assumption. They are low-value writes; record this in the security notes, and rate-limit quick-add to 50 per day per actor.
    - **Recorded (Phase 3).** A pushed cashier op of `shortList.add` / `shortList.update` / `shortList.close` is accepted without proof of the actor, like a sale. What a stolen device could write is short-list rows (at most `SHORT_LIST_DAILY_LIMIT` = 100 a day per person, `RATE_LIMITED` beyond), their status, and an advance, which is the same customer payment `payment.collect` (already sale.create) allows. Every id a row names (product, customer, sale, purchase) must be the shop's own. Noted at `actorIsProven` in `src/server/sync/push.ts` and in `src/server/commands/short-list.ts`.

---

## 15. UI, screens and navigation

### 15.1 Screens (pharmacy UI is lazy, under `src/features/pharmacy/ui`)
| Screen | Route | Key interactions | Phase |
|---|---|---|---|
| Customize → ব্যবসার ধরন (business type) | `/customize/business-type` | Owner switch (wizard in 1C) | 1A |
| Customize → ফার্মেসি তথ্য (pharmacy details) | `/pharmacy/profile` | Licence, pharmacists (add/end), DNC, BIN, accreditation | 1B |
| Customize → ফার্মেসি নিয়ম (pharmacy rules) | `/pharmacy/policy` | Default discount, rounding, receipt batch; Rx and caps in Phase 2 | 1B |
| Customize → ওষুধের তালিকা (medicine list) | `/pharmacy/catalog` | Download status, version, update, link products | 1C |
| ওষুধ ও পণ্য (medicines and products) | `/products` | Sellable "৯ পাতা ৫ ট্যাব", nearest expiry, filters: company, generic, rack, "not in catalog", "review" | 1B |
| Medicine add / edit | `/products/new`, `/products/edit` | Catalog search first; pack builder ("১ বক্স = [১০] পাতা, ১ পাতা = [১০] ট্যাব"); MRP; rx class; rack; no-discount toggle | 1A/1C |
| Product view → batches | `/products/view?id=` | Qty, expiry, MRP, cost, status; quarantine, MRP edit, transfer | 1B |
| POS | `/pos` | Unit chips, batch tag and picker, expired block, quick-add, inline patient/doctor | 1A–1C |
| Purchase entry + opening stock | `/purchases/new` (mode toggle) | §7.4 grid; Excel paste | 1B |
| মেয়াদ (Expiry) | `/pharmacy/expiry` | Tabs: by month, already expired, weekly check, stock problems | 1B |
| রেজিস্টার (Registers) | `/pharmacy/registers` | Antibiotic, dispensing, controlled, purchase; A4 and CSV | 2 |
| অর্ডার (Orders) | `/pharmacy/orders` | Short list + today's order, grouped by company, WhatsApp share | 3 |
| কোম্পানি ফেরত (Company returns) | `/pharmacy/returns`, `/new`, `/view?id=` | Builder by manufacturer; settle sheet | 4 |
| স্টক গণনা (Stock count) | `/inventory/count` | Batch-wise count | 4 |
| Dashboard cards | `/dashboard` | §10 | 1B+ |

### 15.2 Bangla terms
Glossary terms used by core UI go in the core messages. The counter uses everyday words; formal words appear only in printed registers.

| English | Counter (POS / screens) | Printed registers |
|---|---|---|
| Strip / Box / Tablet / Capsule | পাতা / বক্স / ট্যাব / ক্যাপসুল | same |
| Loose / cut strip | খুচরা / কাটা পাতা | same |
| Batch no. | ব্যাচ নং | same |
| Expiry / expired | মেয়াদ / মেয়াদ শেষ | মেয়াদোত্তীর্ণ |
| Near expiry | মেয়াদ শেষের পথে | same |
| MRP | এমআরপি | সর্বোচ্চ খুচরা মূল্য |
| Trade price / commission | টিপি / কমিশন | same |
| Bonus / free | বোনাস / ফ্রি | same |
| Generic / company | জেনেরিক / কোম্পানি | same |
| Prescription / doctor / patient | প্রেসক্রিপশন / ডাক্তার / রোগী | same |
| Alternative | বিকল্প | — |
| Short list | ঘাটতি খাতা | — |
| Company return / replacement | কোম্পানি ফেরত / রিপ্লেস | same |
| Rep | এমপিও / রিপ্রেজেন্টেটিভ | — |
| Quarantine | আলাদা রাখা (বিক্রি বন্ধ) | same |
| Write-off | বাদ / নষ্ট | বাদ দেওয়া |
| Receipt | ক্যাশ মেমো | same |
| Rack | র‍্যাক | — |
| Drug licence / pharmacist | ড্রাগ লাইসেন্স / ফার্মাসিস্ট | same |
| Due | বাকি | same |
| Complete the full course | সম্পূর্ণ কোর্স শেষ করুন | same |

---

## 16. Phased delivery

**Release order:** deploy the server before the client for every phase that touches payloads (N20). Rolling back past Phase 1A's server needs a coordinated client rollback.

### Phase 0: Field check (parallel, about 1 week, owner-led)
- Photograph 10 invoices from 3–5 shops (Square, Beximco, Incepta, a Mitford wholesaler). Check the columns, bonus forms, VAT, and whether a batch no. is present.
- A pharmacist and a lawyer review the narcotic, psychotropic and precursor seed list (Q4).
- Read the actual DGDA Nov 2025 antibiotic circular. Does it require a signature (Q6)?
- Recruit 2–3 pilot shops.

### Phase 1: Pilot-ready pharmacy (three mergeable slices)

**1A: Ledger and packs (M).** Every slice ends with the grocery regression gate green.
- **Scope:**
  - `businessType` setting, store mirror, shopGate fields, `/api/stores/current`, `useBusinessType`, nav gating; operator panel and script `--type pharmacy`.
  - `SETTING_SCHEMAS`.
  - Pharmacy units with locked decimals.
  - `product.packs/mrp/aliases/maxDiscountBp/kind`, and the base-unit immutability guard.
  - `src/lib/packs.ts` and the `stockQty` checklist (§14.4).
  - `OP_SCHEMA_VERSION` 2, and the `package.json` version bump.
  - Sale lines `factor` + `priceRef`; POS unit chips; the default discount via `discountBp`.
  - `store.cashRounding` `nearestCapped`.
  - Refunds and voids in base units.
  - Receipt pack lines in all three renderers.
- **Files:**
  - `src/lib/{packs,sale-math,refund,units}.ts`, `src/schemas/{product,sale,return,setting}.ts`
  - `src/commands/definitions.ts`, `src/commands/local/*`
  - `src/server/commands/{sales,products,master-data,prepare,registry}.ts`, `src/server/shop-status.ts`, `src/server/onboarding.ts`, `src/server/admin-shops.ts`
  - `src/db/local/apply-server.ts`, `src/stores/cart.ts`, `src/components/pos/*`, `src/components/products/*`
  - `src/lib/print/receipt-model.ts`, `src/config/nav.ts`, `src/hooks/use-business-type.ts`
- **Acceptance:**
  - Product B (3×10, box MRP ৳455) sells as 1 box, 1 strip and 7 tabs: ৳455.00, ৳151.66 and ৳106.12, bill ৳712 (rounding −78).
  - A crafted payload priced above its own `priceRef` is rejected.
  - **A cashier (no `sale.priceOverride`) sells 1 strip and the server accepts it**, storing `listPrice` = the strip level price and `unitCost` = `purchasePrice × 10` (§6.6 step 4).
  - A strip-to-tab partial return refunds correctly.
  - Grocery `pos.spec.ts` stays green, and the grocery request budget is unchanged.

**1B: Batches, purchase, opening stock, expiry (L).**
- **Scope:**
  - `batches`, Dexie v8, movement `batchId`/`costDelta`, `upsertBatch`, stubs, sticky pull flags, `MIN_BATCH_APP_VERSION`.
  - Undo, overlays and `HAS_EFFECTS`; `verify-stock`.
  - `allocateCart` (cart-wide, pack-aware, pool-first, all-expired block) on the device and in `prepare`.
  - The expired hard block and clock checks.
  - Purchase grid with factor, freeQty, expiry, optional batch no., MRP, and the TP mode (a).
  - Opening-stock grid and Excel paste (`stock.opening`).
  - Voids and returns per batch, with per-line restock.
  - `batch.update`/`transfer`, partial quarantine.
  - Expiry screen (by month, expired, weekly check, stock problems); exceptions list.
  - `pharmacy.profile` and the minimal `pharmacy.policy`; receipt licence, pharmacist and batch lines.
  - Dashboard cards; `batches` as an online resource.
- **Files:** add `src/lib/{batches,expiry,purchase-math}.ts`, `src/schemas/purchase.ts`, `src/server/commands/purchasing.ts`, `src/server/sync/{pull,collections}.ts`, `src/db/local/{types,db}.ts`, `src/sync/undo.ts`, `src/setup/rows.ts`, `src/components/purchases/*`, `src/data/spec.ts`, `src/server/data/service.ts`, `src/reports/*`, `scripts/verify-stock.mjs`, `src/features/pharmacy/**`.
- **Acceptance:**
  - Buy 10+1 boxes of Product B, batch BX2307A, 07/27: due ৳3,748.50, 330 tabs.
  - Go **offline** and sell 1 box, 1 strip and 7 tabs. Stock shows **"৯ বক্স ১ পাতা ৩ ট্যাব" (283 tabs)**. Sync; a second device shows the same.
  - An expired batch can't be sold, even when it is the only stock.
  - MRP lowered on device B while device A sells offline: A's sale is kept and flagged.
  - A rejected purchase reverts the local batch qty and cost.
  - Return 1 box of that 10+1 purchase to the supplier: −30 tabs from batch BX2307A, value = landed cost per tab × 30, and the batch average cost is unchanged.
  - Quarantine 30 tabs of the batch: both twins keep the same average cost (1135.9 poisha/tab).
  - §12 rows 42–52 and 60–62 are covered by tests.
  - 200 opening items are entered in under one hour (pilot timing).
  - Pharmacy sale ≤ 13 commands. A grocery pull issues no batch queries. `verify-stock` is clean on the fixtures.

**1C: Lean catalog (L).**
- **Scope:**
  - Build pipeline (OCL import, DGDA export cross-check, form mapping, classification seed after the Q4 review, overrides, operator review queue).
  - Public manifest and chunk endpoints.
  - Device DB with resumable staged import.
  - Token prefix search with the on-device benchmark.
  - "Add to shop" (`medicine.create`), cashier `medicine.quickAdd`, `pharmacyProducts`, `product.rebase`, the retail → pharmacy wizard and link-to-catalog.
  - Banned/recalled block; sale-line `ph` snapshot.
- **Acceptance:**
  - About 30k items download in under 60 s on 4G and resume after a reload.
  - "napa 500" and "omeprazole 20 cap" return the right item first, in under 50 ms on a mid-range Android.
  - A banned item is blocked.
  - A catalog update never changes a store's MRP.
  - A strip-unit retail product rebases to tabs with its stock × 10.

**Pilot starts after 1C.**

### Phase 2: Counter compliance and discounts (M)
- **Scope:**
  - rx classes active; automatic antibiotic register; optional inline patient/doctor; opt-in Rx sheet (`ask`/`require`); narcotic rules with the DNC licence; psychotropic recording; `rxRecords` and privacy stripping.
  - Registers screen (antibiotic, dispensing, controlled, purchase) with A4 and CSV.
  - Signature line (per Q6).
  - Cashier cap with PIN; company caps; customer `discountBp`.
  - Alternatives sheet; "আগের মতো দিন" (repeat bill); below-cost warning.
  - Licence and pharmacist reminders; catalog update badges; profit by company.
- **Acceptance:**
  - An antibiotic sale needs zero extra taps and appears in the register.
  - A narcotic sale without a DNC licence is blocked on the device and online, and flagged when pushed.
  - A customer at 12% sells through a cashier capped at 10%.

### Phase 3: Purchasing depth and ordering (M)
- **Scope:**
  - TP modes (b) and (c); `extraCost`; `dueDate`; cross-product bonus; `supplier.companyIds`.
  - Did-you-mean on batch no.; the 24 h manager MRP fix.
  - Short list with advances; reorder by generic; "আজকের অর্ডার" (today's order) with WhatsApp share.
- **Acceptance:**
  - The §7.2 numbers come out exactly in mode (a). Modes (b) and (c) reproduce the §7.3 examples exactly (৳391.68 and ৳400.40). Mode (c) is not expected to hit ৳382.50, because no whole-basis-point commission does.
  - The order list groups by manufacturer and shows quantities in boxes.

### Phase 4: Company returns, counts, exchanges (M)
- **Scope:**
  - Company returns (`later` + `purchaseReturn.settle`, replacement purchases, grouping by manufacturer, money stuck), with cash-drawer parity.
  - `stock.count`; invoice-less returns; exchange; clearance discount; expired/damaged register and the inspection list.
- **Acceptance:**
  - §12 rows 53–59 and 63 are covered by tests. (Rows 42–52 and 60–62 ship and are tested in 1B; see its acceptance.)
  - A count during sales on another device keeps both effects.
  - A replacement settlement gives batch cost = claim value spread by TP.

### Phase 5: Launch hardening (M)
- **Scope:**
  - Host branding (client-side) and the manifest rewrite; `PHARMACY_APP_URL`; signup radio cards.
  - Manifest-based precache split (§3.6).
  - Catalog deltas; phonetic skeleton and Bangla transliteration (if the miss log justifies them).
  - Turnover vs VAT report; "not in catalog" review; shelf labels with MRP and expiry.
- **Acceptance:**
  - The grocery precache holds no pharmacy-only chunk, and every core route works offline.
  - The pharmacy host shows the right manifest name.
  - A 300-row delta applies in under 2 s.

### Later / ideas
GS1 DataMatrix parsing, crowd-sourced pack and MRP (after 50+ pharmacy stores and a terms-of-service clause), DGDA price file, Rx photo upload (R2), temperature log, Model-Pharmacy warnings, Mushak 6.3, delivery orders, and the grocery packs/batches toggle.

---

## 17. Testing plan

### 17.1 Unit tests (Vitest)
- **`packs.test.ts`:**
  - `levelPrice` for every §5.4 example.
  - Property test with fast-check: any mix of levels adding up to `mrpPer` base units costs ≤ `mrp`.
  - `formatPackQty` in Bangla and English, including per-batch loose tabs.
  - `stockQty` with free qty.
- **`batches.test.ts`:**
  - FEFO order: pool first, then expiry, with the sentinel last.
  - Cart-wide allocation with two lines of one product.
  - Box from a single batch, and the split fallback.
  - Pinned-batch overflow.
  - **All stock expired → blocked.** Pool > 0 plus expired → only the pool is used.
  - The §6.3 worked example.
  - Lowest-price rule (§5.4 K).
  - Store-tz boundary: 31 Jul 2027 23:59 Dhaka is sellable, 1 Aug 2027 00:00 is blocked, with the device tz set to UTC.
  - Clock-skew refusal.
- **`expiry.test.ts`:** every format in §7.4, Bangla digits, leap February, month 13, expiry ≤ mfg, "Use before", the 15-year limit.
- **`sale-math`:**
  - `nearestCapped` never makes the total exceed Σ list (example J).
  - The cap maths includes the +lines tolerance.
- **`purchase-math.test.ts`:**
  - Bonus, `extraCost` by value and by qty, a free-only line, the §7.2 numbers.
  - The three TP modes.
  - The shares add up exactly.
- **`refund.test.ts`:**
  - Sell 1 box; return 1 strip + 4 tabs in two returns, then the rest. The refunds sum exactly to the line net.
  - Full return of a rounded bill = the amount paid, for a bill rounded down (৳144.08 → ৳144) and one rounded up (৳144.60 → ৳145).
- **Batch id:** normalisation (NFKC, Bangla digits), `NB:` keys, and determinism using the synchronous hash.
- **Catalog:** tokeniser, most-selective-token choice, ranking.

### 17.2 Server and sync tests (mongodb-memory-server replica set)
- **`sales.test.ts` (pharmacy):**
  - `priceRef` contradiction → rejected.
  - Stale MRP → accepted and flagged.
  - `aboveMrp` flag.
  - Cap, narcotic and Rx reuse → flagged, never rejected when pushed; rejected through `prepare`.
  - Unknown batch → stub. Another product's batch → pool + audit.
  - 11000 → no retry.
  - v1 payload → `factor` 1.
  - Allocation mismatch normalised.
  - `unitCost` from the batch average.
- **`purchasing.test.ts`:**
  - Deterministic id verified by the server; two devices on the same batch converge to one.
  - Stub filled by a later purchase.
  - Higher MRP on top-up is flagged.
  - Pool conversion.
  - Void after a partial sale.
- **`sync.test.ts`:**
  - **The overlay keeps unsynced batch qty through a pull.**
  - A rejected or discarded sale, purchase, adjust, opening or transfer reverts batch qty and cost, and deletes phantom batches.
  - Two offline devices drive a batch negative; both sales are kept.
  - Sticky flags gate the pull, and a pharmacy → retail → pharmacy round trip loses nothing.
  - 426 for an old `appVersion` on a batch store, never on a grocery store.
  - The Dexie v8 upgrade does not reset a grocery device's cursor.
- **Other server tests:**
  - `tenant-isolation.test.ts`: new collections listed; catalog collections global.
  - `request-budget.test.ts`: grocery ≤ 11, pharmacy ≤ 13, and the new purchase budget.
  - `shop-export.test.ts`: round trip with batches, Rx and settlements.
  - **Cash parity:** a `cashBack` settlement appears in the drawer on the device and on the server.
  - **Report parity:** expiry by month, stock value, controlled running balance (all movement types), base-unit quantities in `reports.ts`.
  - `spec.test.ts`: `aliases` search and the `batches` resource.
  - **Cost hiding:** `shape` and `hideCostInChanges` for batches and returns.
  - **`verify-stock` fixtures:** a clean shop, plus drift that gets repaired.

### 17.3 Performance tests
- FEFO across 20 batches in under 1 ms.
- A 2,000-row chunk import in under 300 ms (Node).
- **The on-device catalog search benchmark** (a manual script on a reference Android) is part of the 1C acceptance.

### 17.4 End to end (Playwright)
- **`pharmacy-pos.spec.ts`:** buy 10+1 → go offline → sell box, strip and 7 tabs → check the receipt figures → go online → a second context shows 283 tabs. Run it in both offline and `E2E_MODE=online`.
- **`pharmacy-expiry.spec.ts`:**
  - An expired-only product is blocked.
  - Near-expiry tag.
  - Weekly check correction.
  - From Phase 4: build a company return → settle as credit → the supplier due drops.
- **`pharmacy-opening.spec.ts`:** paste 50 rows and see them on the Expiry screen.
- **`pharmacy-rx.spec.ts`** (Phase 2):
  - An antibiotic sale adds no taps and appears in the register.
  - A narcotic sale without a DNC licence is blocked.
- **Phase 5:**
  - `pharmacy-host.spec.ts`: manifest and branding.
  - **Grocery offline:** every core route works, and no pharmacy chunk is cached.
- **The existing `pos`, `purchasing`, `returns` and `offline-sync` specs stay unchanged and green** (the grocery gate).

---

## 18. Open questions for the owner (each has a recommended default)

| # | Question | Recommended default |
|---|---|---|
| Q1 | D1 says grocery devices never download pharmacy code. Can the precache split wait for Phase 5, with a 150 KB gz budget until then? Grocery devices never *run* that code. | **Yes, defer.** Revisit if the budget is hit sooner. |
| Q2 | Rounding mode | `nearestCapped`. Rounding down every bill costs about ৳4–5k a month at a busy counter. |
| Q3 | Default discount and cashier cap | Default 0%, cashier cap 10%, customer % set by the owner and exempt from the cap. Insulin and baby formula `maxDiscountBp 0`. |
| Q4 | Controlled-drug classification | Narcotic = hard rules. Psychotropic = record only. Precursors such as pseudoephedrine combinations = `rx`. **Pharmacist + lawyer review before seeding.** |
| Q5 | Antibiotic Rx prompt | `record` (no prompt, automatic register). Shops can opt in to `ask` / `require`. |
| Q6 | Signature line on antibiotic receipts | On by default for antibiotic bills only, pending a read of the actual circular (one line costs nothing). |
| Q7 | Restock returned loose tablets? | Yes when the blister pockets are intact (default). Opened, cold-chain and liquid items are not restocked. |
| Q8 | Catalog data permission | Launch with OCL/DGDA plus attribution; send the DGHS/DGDA letter now (also ask for the price file); never use medex-derived data. |
| Q9 | Pricing | Same ৳599 / ৳2,999 / ৳5,999 plans, catalog included. Revisit after 20 shops. |
| Q10 | Selling a catalog medicine not yet entered | Yes, through quick-add; it is `uncounted` until stock is entered. |
| Q11 | Default data mode for pharmacy shops | Offline (the edge over MedShelf). Online is supported through prepare-side allocation. |
| Q12 | Batch no. required? | No. Expiry is required, batch no. optional. Make batch no. required only when `accreditation ≠ 'none'`. |
| Q13 | Company return window | 90 days before expiry (companies ask for about 3 months' notice). |
| Q14 | Expose packs and batches to grocery shops | Later, behind a Customize toggle. |

---

## Appendix A: Considered and rejected

| Critique suggestion | Decision |
|---|---|
| Server rejects above-MRP, over-cap, Rx-reuse and no-licence sales (draft N5/N17) | Rejected in favour of N10: block on the device and online, flag offline pushes. Rejecting would erase real sales. |
| Auto-split cart lines by MRP (draft) | Replaced by the lowest-price rule (N5). It is simpler and legally safer when the government cuts MRP. |
| Unbatched pool sells last (draft) | Reversed. It is the oldest stock, so it sells first. |
| Batch id including the exact expiry day (draft) | Rejected. The key is the batch no. when present (expiry is then an attribute, and a differing expiry prompts a correction, §7.4), else the expiry month, so invoices without a batch no. still work and day-level noise does not split batches. |
| Rounding always down (draft) | Rejected. `nearestCapped` meets the MRP rule without losing about ৳0.50 per bill. |
| New `supplierClaims` document family (draft) | Rejected. Purchase returns are extended with "later" plus settlements, and the cash drawer already reads returns. |
| Simplicity: no "pending" company returns, settle immediately | Partly rejected. "Later" settlement is kept because money stuck with companies is a top owner complaint. Settlements reuse the return maths. |
| Marker-grep precache split in Phase 1 (draft) | Rejected. It is unreliable (chunk merging, too late after the build). Replaced by a manifest-based split in Phase 5. |
| Rewrite `/` on the pharmacy host via `src/proxy.ts` | Rejected. `/` is the auth redirect, start URL and SW fallback. Branding is client-side and the manifest uses a `next.config` rewrite. |
| Global Dexie cursor reset in v8 | Rejected. Grocery devices would re-download everything. The reset is conditional on sticky flags. |
| `x-app-build` / `UPDATE_REQUIRED` (draft) | Rejected. Reuse the existing `appVersion` + 426, and bump the version. |
| Gate pulls on `businessType` (draft, simplicity) | Rejected. It loses docs across switches. Sticky flags are used instead. |
| Simplicity: drop the version gate entirely | Rejected. `factor` changes what `qty` means, so a schema version and an app version gate are cheap insurance. |
| Crowd-sourced MRP and DGDA price crawl | Deferred (crowd) and cut (crawl). Too few stores at first, ToS work, and stale data. |
| GS1 DataMatrix in Phase 3 | Deferred to later. Few BD packs carry it. |
| `product.merge` | Cut. Replaced by `product.rebase` (factor 1) plus hide. |
| Per-device "last level sold" chip memory, `looseSale`, `PackLevel.sell/buy/price` | Cut for simplicity. All levels show and the strip is the default. |
| Antibiotic "< 6 units" course check | Cut. Clinically wrong (a 3-tab azithromycin course). The note is always printed, with an optional `courseQty`. |
| Rx-reuse block for psychotropics | Rejected. It breaks monthly refills, so it is a warning only. Narcotics keep a device block. |
| `policy.blockZeroStockOnline`, `nearExpiryBlockDays`, `returnWindowDays`, `claimWindowDays`, `acceptsCutStrips`, purchase `source` | Cut or hard-coded (simplicity). |
| Per-store running Rx serial | Rejected. It can't be issued offline by several devices, so serials are computed at print time. |
| Catalog chunks both CDN-cached and auth-protected (draft) | Contradictory. The catalog is public registry data, with no auth plus rate limits. |
| Simplicity: put pharmacyProducts off until after Phase 1 | Partly accepted. They arrive in 1C together with the catalog, which is still inside the pilot phase. |
| Pharmacist: minimal catalog inside Phase 1 | Accepted. Phase 1 = 1A + 1B + 1C, and the pilot starts after 1C. |

---

## Appendix B: Sources

**Law and regulation**
- Drugs and Cosmetics Act 2023 (Act 29), full text: https://bdlaws.minlaw.gov.bd/act-print-1447.html. Licensing s.14–15, price s.30, registration s.22, expired/banned/antibiotics s.40, pharmacist supervision s.45–46, enforcement s.56/63/69.
- DCA 2023 English translation: https://asiaactual.com/wp-content/uploads/2023/10/Bangladesh-Drug-and-Cosmetics-Act-2023-English.pdf. Expired-medicine penalty.
- Narcotics Control Act 2018, chapter 3: https://bdlaws.minlaw.gov.bd/act-1276/act-chapter-print-2157.html. DNC licence s.9, one purchase per Rx s.12.
- NCA 2018 schedule: https://bdlaws.minlaw.gov.bd/upload/act/1276___Schedule.pdf. The scheduled drug list (classes unconfirmed).
- NCA amendment 2026: https://bdlaws.minlaw.gov.bd/act-1730.html. Exists; not read.
- Tapentadol declared a narcotic: https://thefinancialexpress.com.bd/national/bd-declares-tapentadol-as-narcotic-substances-1594394166
- DGDA antibiotic directive, Nov 2025: https://www.ittefaq.com.bd/762992/. Prescription, register, cash memo, red label, advice to complete the course.
- WHO, red antibiotic label: https://www.who.int/bangladesh/news/detail/07-03-2023-establishing-red-label-of-antibiotics-for-curbing-antimicrobial-resistance-in-bangladesh
- Model Pharmacy guideline (Level 1): https://www.slideshare.net/slideshow/guideline-for-model-pharmacy-in-bangladesh-level-1-75835650/75835650. Register fields, 2-year record keeping, storage.
- National Model Pharmacy accreditation guideline 2024: https://cdn3.ogrlegal.com/files/drug/guidelines/National_Guideline_on_Accreditation_of_Model_Pharmacy_and_Model_Medicine_Shop_in_Bangladesh.pdf. 39 OTC medicines, inspection checklist, DGDA PMS.
- Model pharmacies "only on paper": https://www.tbsnews.net/bangladesh/health/model-pharmacies-only-paper-176914
- DNCRP fines for overcharging: https://bangladeshpost.net/posts/pharmacies-overcharging-for-medicine-to-face-music-dncrp-156595 , https://www.dhakatribune.com/amp/bangladesh/321087/bogra-pharmacy-owner-fined-20k-for-overpricing
- Mobile-court enforcement (expired, sample and foreign medicine): https://www.dhakatribune.com/bangladesh/nation/404303/pharmacy-owner-fined-tk-5-000-for-storing , https://www.bssnews.net/district/365654 , https://www.somoyerkonthosor.com/index.php/post/2026/11/16/6afabd4805a42
- Antibiotics without prescription still widespread: https://www.tbsnews.net/bangladesh/antibiotics-sale-without-prescription-rampant-despite-high-court-ban , https://www.tbsnews.net/bangladesh/health/stronger-pharmacy-monitoring-needed-curb-antibiotic-misuse-dgda-dg-1545716

**VAT and pricing**
- Medicine VAT built into MRP; retailer commission: https://thefinancialexpress.com.bd/views/taxing-the-sick-unfairly-1566749843 , https://www.dhakatribune.com/bangladesh/370919/new-vat-on-drugs-will-be-cause-for-more-pain-fear
- 2.4% trade VAT and the 3% rollback: https://taxpertbd.com/vat-rates-chart-fy-2025-26/ , https://today.thefinancialexpress.com.bd/first-page/increase-in-vat-lifted-or-cut-on-various-items-1737570798
- VAT thresholds: https://taxsummaries.pwc.com/bangladesh/corporate/other-taxes
- Price rises Nov/Dec 2026: https://bdnews24.com/health/oe7l606s3a
- Price policy rollback: https://www.dhakatribune.com/bangladesh/health/417486/drug-policy-rollback-revives-old-medicine-rules , https://en.prothomalo.com/bangladesh/hx125jfmsf
- Overcharging on loose quantities (CAB): https://thefinancialexpress.com.bd/trade/yawning-gap-between-mill-gate-and-retail-medicine-prices
- Commission levels and MRP missing on cut strips: https://www.dailykaratoa.com/article/182621 , https://unb.com.bd/category/Bangladesh/chemists-druggists-demand-25-commission-hike-from-pharmaceutical-companies/170153
- Discount caps by local associations: https://www.dailyjanakantha.com/bangladesh/news/801177

**Practice**
- Procurement via reps, records rarely kept, 65% without a prescription: https://dx.doi.org/10.1186/s40545-017-0108-8
- Partial courses for money, baki: https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0287009
- Expiry return to companies: https://www.banglaedition.com/health/2026/07/15/266492 , https://www.thedailystar.net/node/1757170 , https://agamisokal.com/archives/5912
- Customer return policies (example): https://medeasy.health/bn/return
- Brand substitution: https://banglajol.info/index.php/JPharma/article/view/64146/45039
- Pack and price levels (Napa 51×10, Seclo 12×10): https://medex.com.bd/index.php/brands/10452/napa-500-mg-tablet , https://medex.com.bd/brands/1958/seclo-20-mg-ec-capsule (spot checks only; not a data source)

**Catalog**
- DGHS OCL terminology server API: https://api.tr.ocl.dghs.gov.bd/orgs/MoHFW/sources/DGDA-Drugs/ (base registry)
- FHIR CodeSystem, DGDA drug registry: https://fhir.dghs.gov.bd/core/CodeSystem-dgda-drug-registry.json (ownership and attribution)
- DGDA allopathic database: https://dgda.gov.bd/index.php/registered-products/allopathic (export cross-check, price pages)
- medex terms of use (why we don't scrape): https://medex.com.bd/terms-of-use
- Scraped datasets to avoid: https://github.com/ahmedshahriar/bd-medicine-scraper , https://data.mendeley.com/datasets/zhtvkny53n/1
- No GS1 member organisation for BD: https://gs1.org/prefixes . GS1 DataMatrix: https://www.gs1.org/sites/default/files/gs1_datamatrix-final_approved.pdf , https://www.gs1.org/docs/barcodes/GSCN_21-040_HealthcareExpDate.pdf
- Drug approval backlog: https://www.thedailystar.net/opinion/editorial/news/revive-drug-approval-committees-urgently-3949676

**Competitors**
- MedShelf (FEFO, cost hidden from staff, no offline): https://medshelf.app/
- PharmaZ247 (offline, controlled register, licence alerts): https://www.pharmaz247.com/
- HisabPlus (box/strip/piece, dues by company): https://hisabplus.com/pharmacy-software-bangladesh
- GPOS (loose sale from one stock, Rx photo): https://gposs.com/pharmacy-pos-software/
- MediPOS / Pulse Tech: https://pulsetechltd.com/
- Marg multi-unit billing: https://care.margcompusoft.com/margerp/inventory/2001/1/How-we-can-enable-multi
- GoFrugal I/U concept: https://community.gofrugal.com/portal/en/kb/articles/i-u-concept
- Logic ERP batch-wise free schemes: https://kb.logicerp.com/logic-erp-in-action-a-feature-overview/distribution/billing/batch-wise-free-schemes
- MSH/DGDA pharmacy software spec (2019): https://hotjobs.bdjobs.com/jobs/msh/RFQ-78.pdf
- Business Central strict expiration (FEFO): https://learn.microsoft.com/en-us/dynamics365/business-central/warehouse-picking-by-fefo
