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
  const [result] = await runCommands(db, ctx, [{ type, input: rawInput }]);
  return result;
}

/** One command of a {@link runCommands} list. */
export interface CommandCall {
  type: CommandType;
  input: unknown;
}

/**
 * Several commands saved together, in order, in ONE transaction: all of them (each with its own
 * queued operation) or none. An exchange is a return and a new sale made this way (plan §8.7).
 */
export async function runCommands(
  db: StoreDB,
  ctx: LocalContext,
  calls: readonly CommandCall[],
): Promise<Array<{ operationId: string }>> {
  const now = new Date().toISOString();
  const steps = calls.map(({ type, input: rawInput }) => {
    const def = COMMANDS[type];
    const input: unknown = def.input.parse(rawInput);
    if (!can(ctx.role, def.permission))
      throw new PermissionError(def.permission);
    return { type, def, input, operationId: newId() };
  });
  // The handlers, those of the pharmacy's own commands loaded now: nothing may be waited for inside
  // the transaction but the database itself.
  const handlers = (
    steps.every(({ type }) => type in localCommands)
      ? localCommands
      : {
          ...localCommands,
          ...(await import("./pharmacy-commands")).pharmacyCommands,
        }
  ) as Record<CommandType, unknown>;
  // The pharmacy commands' catalog facts, read before the transaction (the catalog is another
  // database). Nothing for a grocery command.
  const readCatalog = async () => {
    const facts: Array<LocalContext["catalog"]> = [];
    for (const s of steps)
      facts.push(await catalogFactsForCommand(db, ctx, s.type, s.input));
    return facts;
  };

  const apply = async (
    step: (typeof steps)[number],
    catalog: LocalContext["catalog"],
  ) => {
    const { type, def, input, operationId } = step;
    const handler = handlers[type] as LocalHandler;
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
  };
  const attempt = (catalogs: Array<LocalContext["catalog"]>) =>
    db.transaction("rw", db.tables, async () => {
      for (const [i, step] of steps.entries()) await apply(step, catalogs[i]);
    });

  const catalogs = await readCatalog();
  try {
    await attempt(catalogs);
  } catch (error) {
    if (!(error instanceof NeedsCatalogError) || catalogs.every((c) => !!c))
      throw error;
    // The first medicine this device sells (since the app started): nothing was written. Read its
    // catalog facts and run it again; from now on this device's sales read them up front.
    markSellsMedicines(db);
    await attempt(await readCatalog());
  }

  return steps.map(({ operationId }) => ({ operationId }));
}
