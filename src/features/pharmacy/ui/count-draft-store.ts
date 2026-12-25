import { getLocalDb } from "@/db/local/db";
import type { CountDraft } from "../core/count-draft";

/**
 * The count being taken, kept on this device (a shelf takes a while, and a phone call or a closed tab
 * must not lose it). One at a time.
 */

const KEY = "stock-count";

export async function readCountDraft(): Promise<CountDraft | null> {
  const row = await getLocalDb().drafts.get(KEY);
  if (!row) return null;
  try {
    const draft = JSON.parse(String(row.value)) as CountDraft;
    return draft?.sheet?.products && draft.counted && draft.id ? draft : null;
  } catch {
    return null;
  }
}

export async function keepCountDraft(draft: CountDraft | null): Promise<void> {
  if (draft)
    await getLocalDb().drafts.put({ key: KEY, value: JSON.stringify(draft) });
  else await getLocalDb().drafts.delete(KEY);
}
