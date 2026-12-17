import { signOp } from "@/auth/op-proof";
import { can } from "@/auth/permissions";
import type { StoreDB } from "@/db/local/db";
import type { OutboxOp } from "@/db/local/types";
import { newId } from "@/lib/ids";
import {
  COMMANDS,
  type CommandInput,
  type CommandType,
  entityIdsOf,
  OP_SCHEMA_VERSION,
} from "../definitions";
import { PermissionError } from "../errors";
import {
  catalogFactsForCommand,
  markSellsMedicines,
  NeedsCatalogError,
} from "./prepare";
import { type LocalContext, localCommands } from "./registry";

type LocalHandler = (
  db: StoreDB,
  ctx: LocalContext,
  input: unknown,
  now: string,
) => Promise<unknown>;

/**
 * The only way the UI changes business data.
 *
 *   validate → check permission → ONE database transaction:
 *     { apply the change locally, queue the operation for the server }
 *
 * Because both writes share a transaction, a crash can never leave a change without its queued
 * operation (it would never sync) or an operation without its change. Nothing here waits for
 * the network; the caller should nudge the sync manager afterwards.
 */
export async function runCommand<T extends CommandType>(
  db: StoreDB,
  ctx: LocalContext,
  type: T,
  rawInput: CommandInput<T> | unknown,
): Promise<{ operationId: string }> {
  const def = COMMANDS[type];
  const input = def.input.parse(rawInput);
  if (!can(ctx.role, def.permission)) throw new PermissionError(def.permission);

  const now = new Date().toISOString();
  const operationId = newId();
  const handler = localCommands[type] as unknown as LocalHandler;
  // A pharmacy command's catalog facts, read before the transaction (the catalog is another
  // database). Nothing for a grocery command.
  const catalog = await catalogFactsForCommand(db, ctx, type, input);

  const attempt = (catalog: LocalContext["catalog"]) =>
    db.transaction("rw", db.tables, async () => {
      const context: LocalContext = catalog ? { ...ctx, catalog } : ctx;
      const payload = def.payload.parse(await handler(db, context, input, now));
      const op: OutboxOp = {
        operationId,
        type,
        collection: def.collection,
        entityId: entityIdsOf(type, payload)[0],
        entityIds: entityIdsOf(type, payload),
        schemaVersion: OP_SCHEMA_VERSION,
        payload,
        actorUserId: ctx.actorUserId,
        deviceId: ctx.deviceId,
        createdAt: now,
        ...(ctx.proofKey
          ? {
              proof: signOp(ctx.proofKey, {
                operationId,
                type,
                schemaVersion: OP_SCHEMA_VERSION,
                payload,
                actorUserId: ctx.actorUserId,
                deviceId: ctx.deviceId,
                createdAt: now,
              }),
            }
          : {}),
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
      };
      await db.outbox.add(op);
    });

  try {
    await attempt(catalog);
  } catch (error) {
    if (!(error instanceof NeedsCatalogError) || catalog) throw error;
    // The first medicine this device sells (since the app started): nothing was written. Read its
    // catalog facts and run it again; from now on this device's sales read them up front.
    markSellsMedicines(db);
    await attempt(await catalogFactsForCommand(db, ctx, type, input));
  }

  return { operationId };
}
