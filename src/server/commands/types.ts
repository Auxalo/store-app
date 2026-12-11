import type { ClientSession, Db } from "mongodb";
import type { Role } from "@/auth/permissions";
import type { CommandPayload, CommandType } from "@/commands/definitions";
import type { WireChange } from "@/schemas/sync";

export interface ServerCtx {
  db: Db;
  session: ClientSession;
  storeId: string;
  actorUserId: string;
  role: Role;
  deviceId: string;
  /** When the action happened on the device (canonical UTC ISO). Used for last-write-wins. */
  opCreatedAt: string;
  /**
   * The payload version the device wrote the operation in (absent = the current one). A handler
   * whose math changed between versions keeps an older operation on the math its device used.
   */
  schemaVersion?: number;
  /**
   * The device dated the operation more than 10 minutes ahead of the server's clock (its date was
   * corrected on arrival). A batch sale is flagged `clockSkew`: its expiry checks used a wrong day.
   */
  clockSkew?: boolean;
  /**
   * What the "prepare" step already read inside this transaction (the sold products, the customer),
   * so the handler does not read the same records again. Nothing here may outlive the operation.
   */
  scratch?: Map<string, unknown>;
  /**
   * The operation was prepared on the server (online mode): nothing has left the shop yet, so it
   * may still be refused for what changed. Absent for an operation pushed from a phone.
   */
  prepared?: boolean;
}

export type ApplyResult =
  | { status: "applied"; docs: WireChange[] }
  | { status: "conflict"; docs: WireChange[] }
  | { status: "rejected"; error: string; docs?: WireChange[] };

export type ServerHandler<T extends CommandType> = (
  ctx: ServerCtx,
  payload: CommandPayload<T>,
) => Promise<ApplyResult>;
