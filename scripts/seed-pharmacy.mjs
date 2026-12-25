// Demo pharmacy: pnpm db:seed:pharmacy [--reset] [--allow-remote]. See scripts/seed/pharmacy-seed.ts.
// The database must be running (pnpm db:dev for the local one). It refuses any database that is not
// on this computer unless --allow-remote is given.
// The simulated device keeps its data in memory; this must load before anything loads Dexie (the
// bundle loads Dexie first, as part of the app the script imports lazily).
import "./lib/fast-fake-indexeddb.mjs";
import { runTs } from "./lib/run-ts.mjs";

await runTs("scripts/seed/pharmacy-seed.ts");
