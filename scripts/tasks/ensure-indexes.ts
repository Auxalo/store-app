import { getDb } from "@/db/server/mongo";
import { ensureCatalogIndexes } from "@/server/catalog/store";
import {
  ensureSyncIndexes,
  ensureUserIndexes,
} from "@/server/sync/collections";

const db = await getDb();
await ensureSyncIndexes(db);
await ensureUserIndexes(db);
// The medicine catalog (global, read by the public endpoints and the pharmacy counter).
await ensureCatalogIndexes(db);
console.log(`Indexes are in place in database "${db.databaseName}".`);
process.exit(0);
