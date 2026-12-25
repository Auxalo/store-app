import type { CommandArgs } from "@/commands/definitions";
import { refusalCode } from "@/components/returns/void-reason";
import { newId } from "@/lib/ids";
import {
  COUNT_MAX_LINES,
  type CountDraft,
  type CountSent,
  countedLines,
  type Freshened,
  withoutSaved,
} from "./count-draft";

/**
 * Saving a stock count (plan §9.5) so that it is written once and against the right figures,
 * whatever happens to the connection. The screen gives it the ways to send, to keep the draft on the
 * device and to read the records again.
 *
 * What was sent is kept with the draft until its answer is known, and is sent again exactly as it
 * was: the server answers "saved" for an id it has without looking at the lines, so a line counted or
 * corrected since must never go under that id.
 */

export interface CountSaveDeps {
  /** Online the answer can be lost after the count was saved; on the device a refusal is certain. */
  online: boolean;
  send: (input: CommandArgs<"stock.count">) => Promise<unknown>;
  keep: (draft: CountDraft | null) => Promise<void>;
  /** The draft on the records as they are now (`whole`: every product, else those waiting). */
  refresh: (draft: CountDraft, whole: boolean) => Promise<Freshened>;
}

export interface CountSaved {
  /** What is left to count or save (null: nothing). */
  draft: CountDraft | null;
  /** How many lines are saved now. */
  saved: number;
  gone: string[];
  again: string[];
  /** Why the rest was not saved. */
  error?: unknown;
}

/** The server's answers that say the count was looked at and not saved. */
const REFUSED = new Set([
  "COUNT_STALE_PULL",
  "DELETED",
  "NOT_FOUND",
  "INVALID_BATCH",
  "INVALID_INPUT",
  "INVALID_PAYLOAD",
  "ID_COLLISION",
]);

const inputOf = (sent: CountSent): CommandArgs<"stock.count"> => ({
  id: sent.id,
  asOfSyncSeq: sent.asOfSyncSeq,
  lines: sent.lines.map(({ key: _key, ...line }) => line),
  scope: sent.scope,
  note: sent.note,
});

/** The draft with nothing on its way, its next count under an id nothing was sent under. */
const settled = (draft: CountDraft): CountDraft => {
  const { sent: _sent, ...rest } = draft;
  return { ...rest, id: newId() };
};

export async function saveCount(
  start: CountDraft,
  note: string,
  deps: CountSaveDeps,
): Promise<CountSaved> {
  let draft = start;
  const out: Omit<CountSaved, "draft"> = { saved: 0, gone: [], again: [] };
  const take = (f: Freshened) => {
    draft = f.draft;
    out.gone.push(...f.gone);
    out.again.push(...f.again);
  };

  try {
    // 1. What was sent before and never answered: the same again, so it is saved once.
    if (draft.sent) {
      const { sent } = draft;
      const stored = await deps.send(inputOf(sent)).then(
        () => true,
        (error) => {
          const code = refusalCode(error);
          if (code === "ALREADY_DONE") return true;
          // (On the device its own readiness is asked first: that says nothing of the count.)
          if (REFUSED.has(code) && (deps.online || !code.startsWith("COUNT_")))
            return false;
          throw error;
        },
      );
      if (stored) {
        const now = draft.counted;
        const same = sent.lines.filter((l) => now[l.key] === l.counted);
        out.saved += same.length;
        const rest = withoutSaved(draft, same);
        if (!rest) return { ...out, draft: null };
        // Corrected since: counted against figures that count has moved, so they are read again.
        const changed = sent.lines.filter(
          (l) => now[l.key] !== undefined && now[l.key] !== l.counted,
        );
        draft = {
          ...rest,
          waiting: {
            ...rest.waiting,
            ...Object.fromEntries(changed.map((l) => [l.key, 0])),
          },
        };
      }
      draft = settled(draft);
      await deps.keep(draft);
    }

    // 2. Typed lines whose figure was not read yet. One to count again stops here, to be seen.
    if (Object.keys(draft.waiting ?? {}).length > 0) {
      take(await deps.refresh(draft, false));
      if (out.again.length > 0) return { ...out, draft };
    }

    // 3. The count itself.
    const lines = countedLines(draft).slice(0, COUNT_MAX_LINES);
    if (lines.length === 0) return { ...out, draft };
    const sent: CountSent = {
      id: draft.id,
      asOfSyncSeq: draft.sheet.asOfSyncSeq,
      lines,
      scope: draft.scope,
      note,
    };
    draft = { ...draft, sent };
    await deps.keep(draft);
    await deps.send(inputOf(sent));
    out.saved += lines.length;
    const rest = withoutSaved(draft, lines);
    return { ...out, draft: rest && settled(rest) };
  } catch (error) {
    const code = refusalCode(error);
    if (draft.sent && draft.sent.id !== start.sent?.id)
      if (!deps.online || REFUSED.has(code)) draft = settled(draft);
    // The records are not what the sheet says (a product deleted, figures that never were the
    // shop's): read again, with what was typed.
    const wrongFigures = deps.online && code === "COUNT_STALE_PULL";
    if (wrongFigures || code === "DELETED" || code === "NOT_FOUND") {
      if (wrongFigures)
        draft = {
          ...draft,
          waiting: Object.fromEntries(
            Object.keys(draft.counted).map((key) => [key, 0]),
          ),
        };
      await deps.refresh(draft, true).then(take, () => undefined);
    }
    return { ...out, draft, error };
  }
}
