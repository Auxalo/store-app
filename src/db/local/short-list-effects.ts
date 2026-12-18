import type { ShortListStatus } from "@/lib/short-list";
import type { ShortListItem } from "./types";

/**
 * What a short-list edit or close writes on a row ("ঘাটতি খাতা", pharmacy, plan §7.6). One rule for
 * the device handler (src/commands/local/short-list.ts) and the overlay that replays an unsynced
 * edit on top of the server's row (src/db/local/apply-server.ts), so they always agree.
 */

export type ShortListChanges = Partial<
  Pick<
    ShortListItem,
    | "status"
    | "qtyText"
    | "qtyBase"
    | "customerPhone"
    | "companyId"
    | "note"
    | "advanceSaleId"
  >
>;

/**
 * The fields an edit sets: its changes, and when it moves the row to "done" by hand, when (no
 * purchase closed it).
 */
export function shortListChangeFields(
  current: ShortListStatus,
  changes: ShortListChanges,
  now: string,
): ShortListChanges & Pick<ShortListItem, "closedAt" | "closedBy"> {
  const closing = changes.status === "done" && current !== "done";
  return {
    ...changes,
    ...(closing ? { closedAt: now, closedBy: null } : {}),
  };
}

/** The fields a close sets on a row still wanted: done, by which purchase (null: by hand), when. */
export function shortListCloseFields(
  purchaseId: string | null,
  now: string,
): Pick<ShortListItem, "status" | "closedBy" | "closedAt"> {
  return { status: "done", closedBy: purchaseId, closedAt: now };
}
