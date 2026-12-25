import {
  type InspectionBatch,
  type InspectionRow,
  inspectionList,
  isWriteOff,
  type LossMovement,
  type LossReturn,
  type LossRow,
  lossRegister,
} from "@/lib/loss-register";

/**
 * The expired / damaged register and the printable inspection list (plan §10, Phase 4; §12 row
 * 104), assembled from plain records. The device (losses-local.ts) and the server read the same
 * records for the same question and hand them to these functions. The row rules are
 * src/lib/loss-register.ts.
 */

export interface LossReport {
  rows: LossRow[];
  /** What each kind came to (poisha), and how many rows. */
  totals: Record<LossRow["kind"], { value: number; count: number }>;
}

export interface InspectionReport {
  /** The shop's day the expiries were judged against. */
  today: string;
  rows: InspectionRow[];
}

/** The products and batches the register needs the names of, for these records. */
export function lossRefs(
  movements: readonly LossMovement[],
  returns: readonly LossReturn[],
): { productIds: string[]; batchIds: string[] } {
  const products = new Set<string>();
  const batches = new Set<string>();
  for (const m of movements) {
    if (!isWriteOff(m)) continue;
    products.add(m.productId);
    if (m.batchId) batches.add(m.batchId);
  }
  for (const r of returns)
    for (const l of r.lines) {
      if (l.batchId) batches.add(l.batchId);
      for (const part of l.batches ?? [])
        if (part.batchId) batches.add(part.batchId);
    }
  return { productIds: [...products], batchIds: [...batches] };
}

/**
 * The register of a period: `movements` and `returns` are the records made in it (any others among
 * them, such as sales' movements or settlements, are left out here).
 */
export function lossReport(input: {
  movements: readonly LossMovement[];
  returns: readonly LossReturn[];
  batches: ReadonlyArray<{ id: string; batchNo: string; expiry: string }>;
  products: ReadonlyArray<{ id: string; name: string }>;
}): LossReport {
  const rows = lossRegister({
    movements: input.movements,
    returns: input.returns,
    batches: new Map(input.batches.map((b) => [b.id, b])),
    productNames: new Map(input.products.map((p) => [p.id, p.name])),
  });
  const totals: LossReport["totals"] = {
    writeOff: { value: 0, count: 0 },
    discard: { value: 0, count: 0 },
    companyReturn: { value: 0, count: 0 },
  };
  for (const row of rows) {
    totals[row.kind].value += row.value;
    totals[row.kind].count += 1;
  }
  return { rows, totals };
}

/** "মেয়াদ শেষ — কোম্পানি ফেরতের জন্য আলাদা রাখা": what is expired or set aside today. */
export const inspectionReport = (input: {
  batches: readonly InspectionBatch[];
  products: ReadonlyArray<{ id: string; name: string }>;
  today: string;
}): InspectionReport => ({
  today: input.today,
  rows: inspectionList({
    batches: input.batches,
    productNames: new Map(input.products.map((p) => [p.id, p.name])),
    today: input.today,
  }),
});
