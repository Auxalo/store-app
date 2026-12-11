import { getDb } from "@/db/server/mongo";
import { verifyStock } from "@/server/verify-stock";

/**
 * Checks that every product's stock, and every batch's quantity and cost, add up to their stock
 * movements.
 *   pnpm stock:verify [--store <shop id>] [--fix]
 * Without --store every shop is checked. --fix writes one correction movement per record that is
 * off (the record is taken as right), so the two agree again.
 */
const flags = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) continue;
  const next = argv[i + 1];
  if (next !== undefined && !next.startsWith("--")) {
    flags.set(argv[i].slice(2), next);
    i++;
  } else flags.set(argv[i].slice(2), "true");
}

const db = await getDb();
const fix = flags.get("fix") === "true";
const only = flags.get("store");
const stores = only
  ? [only]
  : (
      await db
        .collection<{ _id: string }>("stores")
        .find({}, { projection: { _id: 1 } })
        .toArray()
    ).map((s) => s._id);

let off = 0;
for (const storeId of stores) {
  const result = await verifyStock(db, storeId, { fix });
  if (result.mismatches.length === 0) continue;
  off += result.mismatches.length;
  console.log(`Shop ${storeId}: ${result.mismatches.length} mismatch(es)`);
  for (const m of result.mismatches)
    console.log(
      `  ${m.kind} ${m.id} ${m.field}: record ${m.cached}, movements ${m.fromMovements}`,
    );
  if (fix) console.log(`  wrote ${result.fixed} correction movement(s)`);
}
console.log(
  off === 0
    ? `Stock adds up in ${stores.length} shop(s).`
    : fix
      ? "Corrections written. Run again to confirm."
      : "Run again with --fix to write correction movements.",
);
process.exit(off > 0 && !fix ? 1 : 0);
