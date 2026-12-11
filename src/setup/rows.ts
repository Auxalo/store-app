import { parseMoney } from "@/lib/money";
import { isHeaderRow, parsePastedTable } from "@/lib/paste-table";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { parseQty, roundToUnit } from "@/lib/qty";
import { normalizeSearch } from "@/lib/search";
import {
  DEFAULT_UNIT_CODES,
  type Decimals,
  type UnitCode,
  unitDecimals,
} from "@/lib/units";

/**
 * The first-time setup brings in what a shop already has: products with stock, customers who owe
 * money, suppliers the shop owes. People type rows, or paste them from Excel / Google Sheets; this
 * module reads each row, says what is wrong with it, and finds duplicates. No UI in here.
 */

export type SetupKind = "products" | "customers" | "suppliers";

export const MAX_SETUP_ROWS = 500;

export interface ColumnDef {
  key: string;
  required?: boolean;
  /** Words this column may be called in a pasted header row (English and Bangla). */
  titles: string[];
}

export const COLUMNS: Record<SetupKind, ColumnDef[]> = {
  products: [
    {
      key: "name",
      required: true,
      titles: ["name", "product", "product name", "নাম", "পণ্য", "পণ্যের নাম"],
    },
    { key: "category", titles: ["category", "ক্যাটাগরি"] },
    { key: "unit", titles: ["unit", "একক", "ইউনিট"] },
    {
      key: "purchasePrice",
      required: true,
      titles: ["purchase price", "cost", "buy price", "ক্রয়মূল্য", "ক্রয়"],
    },
    {
      key: "sellingPrice",
      required: true,
      titles: ["selling price", "price", "sell price", "বিক্রয়মূল্য", "বিক্রয়"],
    },
    { key: "stock", titles: ["stock", "quantity", "qty", "স্টক", "পরিমাণ"] },
    {
      key: "lowStock",
      titles: ["low stock", "low-stock level", "alert", "কম স্টক"],
    },
    { key: "barcode", titles: ["barcode", "বারকোড"] },
    { key: "sku", titles: ["sku", "code", "এসকেইউ"] },
  ],
  customers: [
    {
      key: "name",
      required: true,
      titles: ["name", "customer", "customer name", "নাম", "ক্রেতা"],
    },
    { key: "phone", titles: ["phone", "mobile", "ফোন", "মোবাইল"] },
    { key: "address", titles: ["address", "ঠিকানা"] },
    {
      key: "balance",
      titles: ["due", "previous due", "balance", "বাকি", "আগের বাকি"],
    },
  ],
  suppliers: [
    {
      key: "name",
      required: true,
      titles: ["name", "supplier", "supplier name", "নাম", "সরবরাহকারী"],
    },
    { key: "phone", titles: ["phone", "mobile", "ফোন", "মোবাইল"] },
    { key: "address", titles: ["address", "ঠিকানা"] },
    {
      key: "balance",
      titles: [
        "payable",
        "previous payable",
        "balance",
        "due",
        "পাওনা",
        "আগের পাওনা",
      ],
    },
  ],
};

export type RowIssue =
  | "required"
  | "invalidNumber"
  | "positive"
  | "unknownUnit"
  | "tooManyDecimals"
  | "invalidPhone"
  | "duplicate"
  | "exists";

export interface ProductValue {
  name: string;
  category: string;
  unit: UnitCode;
  purchasePrice: number;
  sellingPrice: number;
  openingStock: number;
  lowStockThreshold: number;
  barcode: string;
  sku: string;
}
export interface PartyValue {
  name: string;
  phone: string;
  address: string;
  /** Signed poisha: owed to us (customer) or by us (supplier); negative is an advance. 0 = none. */
  balance: number;
}
export type RowValue = ProductValue | PartyValue;

export interface CheckedRow<V = RowValue> {
  /** Which columns have a problem, and what the problem is. */
  issues: Record<string, RowIssue>;
  /** Present only when the row has no problems. */
  value?: V;
}

/** What the shop already has, so the same list can be pasted twice without making duplicates. */
export interface Existing {
  /** Normalised phone numbers and names (of live customers or suppliers). */
  phones: Set<string>;
  names: Set<string>;
  /** Products: SKUs, barcodes, and `name|unit|price` keys. */
  skus: Set<string>;
  barcodes: Set<string>;
  productKeys: Set<string>;
}

export const emptyExisting = (): Existing => ({
  phones: new Set(),
  names: new Set(),
  skus: new Set(),
  barcodes: new Set(),
  productKeys: new Set(),
});

/** Maps what a person typed for a unit ("kg", "কেজি", "PCS") to a unit code. */
export function makeUnitLookup(
  labels: Partial<Record<UnitCode, string>>,
  /** The codes that may be typed; the shop's units (default: the built-in ones). */
  codes: readonly string[] = DEFAULT_UNIT_CODES,
) {
  const byText = new Map<string, UnitCode>();
  for (const code of codes) {
    byText.set(normalizeSearch(code), code);
    const label = labels[code];
    if (label) byText.set(normalizeSearch(label), code);
  }
  return (text: string): UnitCode | null => {
    const key = normalizeSearch(text);
    return key === "" ? "pcs" : (byText.get(key) ?? null);
  };
}

const cell = (cells: string[], i: number) => (cells[i] ?? "").trim();
export const productKey = (name: string, unit: string, price: number) =>
  `${normalizeSearch(name)}|${unit}|${price}`;

function checkProduct(
  cells: string[],
  unitOf: (text: string) => UnitCode | null,
  decimalsOf: (code: string) => Decimals,
  existing: Existing,
  seen: Existing,
): CheckedRow<ProductValue> {
  const cols = COLUMNS.products.map((c) => c.key);
  const get = (key: string) => cell(cells, cols.indexOf(key));
  const issues: Record<string, RowIssue> = {};

  const name = get("name");
  if (!name) issues.name = "required";

  const unit = unitOf(get("unit"));
  if (!unit) issues.unit = "unknownUnit";

  const price = (key: "purchasePrice" | "sellingPrice") => {
    const text = get(key);
    const value = text ? parseMoney(text) : null;
    if (!text) issues[key] = "required";
    else if (value === null) issues[key] = "invalidNumber";
    else if (value <= 0) issues[key] = "positive";
    return value !== null && value > 0 ? value : 0;
  };
  const purchasePrice = price("purchasePrice");
  const sellingPrice = price("sellingPrice");

  const quantity = (key: "stock" | "lowStock") => {
    const text = get(key);
    if (!text) return 0;
    const value = parseQty(text);
    if (value === null || value < 0) {
      issues[key] = "invalidNumber";
      return 0;
    }
    if (unit && roundToUnit(value, decimalsOf(unit)) !== value) {
      issues[key] = "tooManyDecimals";
      return 0;
    }
    return value;
  };
  const openingStock = quantity("stock");
  const lowStockThreshold = quantity("lowStock");

  const barcode = get("barcode");
  const sku = get("sku");
  const clash = (code: string, key: "barcodes" | "skus", column: string) => {
    if (!code) return;
    if (existing[key].has(code)) issues[column] = "exists";
    else if (seen[key].has(code)) issues[column] = "duplicate";
    else seen[key].add(code);
  };
  clash(barcode, "barcodes", "barcode");
  clash(sku, "skus", "sku");

  if (name && unit && sellingPrice > 0 && !issues.name) {
    const key = productKey(name, unit, sellingPrice);
    if (existing.productKeys.has(key)) issues.name = "exists";
    else if (seen.productKeys.has(key)) issues.name = "duplicate";
    else seen.productKeys.add(key);
  }

  if (Object.keys(issues).length > 0) return { issues };
  return {
    issues,
    value: {
      name,
      category: get("category"),
      unit: unit as UnitCode,
      purchasePrice,
      sellingPrice,
      openingStock,
      lowStockThreshold,
      barcode,
      sku,
    },
  };
}

function checkParty(
  cells: string[],
  kind: "customers" | "suppliers",
  existing: Existing,
  seen: Existing,
): CheckedRow<PartyValue> {
  const cols = COLUMNS[kind].map((c) => c.key);
  const get = (key: string) => cell(cells, cols.indexOf(key));
  const issues: Record<string, RowIssue> = {};

  const name = get("name");
  if (!name) issues.name = "required";

  const phoneText = get("phone");
  if (phoneText && !isValidPhone(phoneText)) issues.phone = "invalidPhone";
  const phone = phoneText && !issues.phone ? normalizePhone(phoneText) : "";

  const balanceText = get("balance");
  let balance = 0;
  if (balanceText) {
    const parsed = parseMoney(balanceText);
    if (parsed === null) issues.balance = "invalidNumber";
    else balance = parsed;
  }

  // The same person: by phone when there is one, otherwise by name.
  if (name && !issues.phone) {
    const key = phone || normalizeSearch(name);
    const set = phone ? "phones" : "names";
    if (existing[set].has(key)) issues.name = "exists";
    else if (seen[set].has(key)) issues.name = "duplicate";
    else seen[set].add(key);
  }

  if (Object.keys(issues).length > 0) return { issues };
  return { issues, value: { name, phone, address: get("address"), balance } };
}

/** Checks every row of one step. Rows after the limit are ignored by the screen, not checked here. */
export function checkRows(
  kind: SetupKind,
  rows: string[][],
  context: {
    existing: Existing;
    unitOf: (text: string) => UnitCode | null;
    /** How many decimals a quantity of a unit may have (default: the built-in units). */
    decimalsOf?: (code: string) => Decimals;
  },
): CheckedRow[] {
  const seen = emptyExisting();
  return rows.map((cells) =>
    kind === "products"
      ? checkProduct(
          cells,
          context.unitOf,
          context.decimalsOf ?? ((code) => unitDecimals(code)),
          context.existing,
          seen,
        )
      : checkParty(cells, kind, context.existing, seen),
  );
}

/** Pasted text → rows for this step, dropping a copied header row. */
export function rowsFromPaste(kind: SetupKind, text: string): string[][] {
  const rows = parsePastedTable(text);
  if (
    rows.length > 0 &&
    isHeaderRow(
      rows[0],
      COLUMNS[kind].map((c) => c.titles),
    )
  )
    rows.shift();
  return rows.slice(0, MAX_SETUP_ROWS);
}

/** What a person can copy to start from: just the column titles, tab separated. */
export const templateText = (titles: string[]) => `${titles.join("\t")}\n`;

/**
 * Product rows name a category in words. Match each one to an existing category (ignoring case and
 * Bangla/English), and list the ones that need creating.
 */
export function planCategories(
  names: string[],
  existing: Array<{ id: string; name: string; nameBn: string }>,
  newId: () => string,
): {
  idFor: Map<string, string>;
  toCreate: Array<{ id: string; name: string }>;
} {
  const known = new Map<string, string>();
  for (const c of existing) {
    known.set(normalizeSearch(c.name), c.id);
    if (c.nameBn) known.set(normalizeSearch(c.nameBn), c.id);
  }
  const idFor = new Map<string, string>();
  const toCreate: Array<{ id: string; name: string }> = [];
  for (const raw of names) {
    const name = raw.trim();
    const key = normalizeSearch(name);
    if (!key || idFor.has(key)) continue;
    const found = known.get(key);
    if (found) idFor.set(key, found);
    else {
      const id = newId();
      idFor.set(key, id);
      toCreate.push({ id, name });
    }
  }
  return { idFor, toCreate };
}

// ---------------------------------------------------------------------------------------------
// Pharmacy opening stock (plan §7.5): a medicine list pasted from Excel, one row per batch.

/**
 * The columns of a pasted opening-stock list. Quantities are in the base unit (tablets); the MRP
 * and the cost are for one strip when the row gives a strip size, else one box, else one tablet.
 */
export const OPENING_COLUMNS: ColumnDef[] = [
  {
    key: "name",
    required: true,
    titles: ["name", "medicine", "product", "নাম", "ওষুধ", "ওষুধের নাম"],
  },
  {
    key: "strip",
    titles: ["strip", "strip size", "per strip", "পাতা", "পাতায়"],
  },
  { key: "box", titles: ["box", "box size", "per box", "বক্স", "বক্সে"] },
  { key: "batch", titles: ["batch", "batch no", "batch no.", "ব্যাচ"] },
  {
    key: "expiry",
    required: true,
    titles: ["expiry", "exp", "expiry date", "মেয়াদ"],
  },
  { key: "mrp", required: true, titles: ["mrp", "এমআরপি"] },
  {
    key: "qty",
    required: true,
    titles: ["qty", "quantity", "stock", "tablets", "পরিমাণ", "স্টক"],
  },
  { key: "cost", titles: ["cost", "tp", "purchase price", "ক্রয়মূল্য"] },
];

export type OpeningIssue =
  | "required"
  | "invalidNumber"
  | "positive"
  | "packBase"
  | "packMultiple"
  | "expiry"
  | "expired"
  | "packMismatch";

export interface OpeningValue {
  name: string;
  /** Tablets in a strip / a box (0: none). */
  strip: number;
  box: number;
  batchNo: string;
  /** "YYYY-MM-DD"; "9999-12-31" for a row that says it has none. */
  expiry: string;
  /** Poisha, printed for `mrpPer` tablets (a strip, else a box, else one). */
  mrp: number;
  mrpPer: number;
  /** Milli tablets. */
  qty: number;
  /** Poisha for `mrpPer` tablets; 0 when not given. */
  cost: number;
}

/** A checked opening-stock row: its problems by column, and its value when it has none. */
export interface OpeningRow {
  issues: Record<string, OpeningIssue>;
  value?: OpeningValue;
}

/** What a row says when it has no expiry printed. */
const NO_EXPIRY_WORDS = new Set([
  "none",
  "no",
  "na",
  "n/a",
  "-",
  "নেই",
  "মেয়াদ নেই",
]);

/**
 * Checks pasted opening-stock rows: the expiry is read like the purchase grid reads it (07/27,
 * JUL-27...), an expired one is refused, the MRP must be above zero, the pack sizes must make sense
 * (a box a multiple of the strip) and the quantity is whole tablets.
 */
export function checkOpeningRows(
  rows: string[][],
  context: {
    today: string;
    parseExpiry: (text: string) => string | null;
  },
): OpeningRow[] {
  const cols = OPENING_COLUMNS.map((c) => c.key);
  return rows.map((cells) => {
    const get = (key: string) => cell(cells, cols.indexOf(key));
    const issues: Record<string, OpeningIssue> = {};
    const name = get("name");
    if (!name) issues.name = "required";

    const size = (key: "strip" | "box") => {
      const text = get(key);
      if (!text) return 0;
      const n = parseQty(text);
      if (n === null || n % 1000 !== 0) {
        issues[key] = "invalidNumber";
        return 0;
      }
      if (n < 2000) {
        issues[key] = "packBase";
        return 0;
      }
      return n / 1000;
    };
    const strip = size("strip");
    const box = size("box");
    if (strip && box && (box <= strip || box % strip !== 0))
      issues.box = "packMultiple";

    const expiryText = get("expiry");
    let expiry = "";
    if (!expiryText) issues.expiry = "required";
    else if (NO_EXPIRY_WORDS.has(expiryText.toLowerCase()))
      expiry = "9999-12-31";
    else {
      const parsed = context.parseExpiry(expiryText);
      if (!parsed) issues.expiry = "expiry";
      else if (parsed < context.today) issues.expiry = "expired";
      else expiry = parsed;
    }

    const money = (key: "mrp" | "cost", required: boolean) => {
      const text = get(key);
      if (!text) {
        if (required) issues[key] = "required";
        return 0;
      }
      const value = parseMoney(text);
      if (value === null) issues[key] = "invalidNumber";
      else if (value <= 0) issues[key] = "positive";
      return value !== null && value > 0 ? value : 0;
    };
    const mrp = money("mrp", true);
    const cost = money("cost", false);

    const qtyText = get("qty");
    const qty = qtyText ? parseQty(qtyText) : null;
    if (!qtyText) issues.qty = "required";
    else if (qty === null || qty % 1000 !== 0) issues.qty = "invalidNumber";
    else if (qty <= 0) issues.qty = "positive";

    if (Object.keys(issues).length > 0) return { issues };
    return {
      issues,
      value: {
        name,
        strip,
        box,
        batchNo: get("batch"),
        expiry,
        mrp,
        mrpPer: strip || box || 1,
        qty: qty as number,
        cost,
      },
    };
  });
}

/** Pasted text → opening-stock rows, dropping a copied header row (at most MAX_SETUP_ROWS). */
export function openingRowsFromPaste(text: string): string[][] {
  const rows = parsePastedTable(text);
  if (
    rows.length > 0 &&
    isHeaderRow(
      rows[0],
      OPENING_COLUMNS.map((c) => c.titles),
    )
  )
    rows.shift();
  return rows.slice(0, MAX_SETUP_ROWS);
}
