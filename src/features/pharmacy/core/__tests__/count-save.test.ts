import { describe, expect, it, vi } from "vitest";
import { ConflictError } from "@/commands/errors";
import { DataError } from "@/data/errors";
import type { CountSheet } from "@/data/stock-count";
import { type CountDraft, freshened, withTyped } from "../count-draft";
import { type CountSaveDeps, saveCount } from "../count-save";

const NOW = 1_800_000_000_000;

/** A shop whose server keeps a count by its id, as src/server/commands/stock-count.ts does. */
function shop(figures: Record<string, number>) {
  const records = { ...figures };
  const counts = new Map<string, Record<string, number>>();
  let seq = 1;
  let answers = true;
  let gone = false;
  const sheet = (): CountSheet =>
    ({
      asOfSyncSeq: seq,
      products: gone
        ? []
        : [
            {
              productId: "p1",
              name: "Seclo 20",
              nameBn: "",
              shelf: "",
              lines: Object.keys(records).map((key) => ({
                key,
                batchId: key,
                batchNo: key,
                expiry: null,
                status: "active",
                expected: records[key],
                recounted: false,
              })),
            },
          ],
    }) as unknown as CountSheet;
  const send = vi.fn<CountSaveDeps["send"]>(async (input) => {
    if (gone) throw new DataError("DELETED", 409);
    if (!counts.has(input.id)) {
      for (const l of input.lines)
        records[l.batchId as string] += l.counted - l.expected;
      counts.set(
        input.id,
        Object.fromEntries(input.lines.map((l) => [l.batchId, l.counted])),
      );
      seq++;
    }
    if (!answers) throw new DataError("OFFLINE", 0);
    return {};
  });
  const kept: Array<CountDraft | null> = [];
  const deps: CountSaveDeps = {
    online: true,
    send,
    keep: async (draft) => {
      kept.push(draft);
    },
    refresh: async (draft) => freshened(draft, sheet(), NOW),
  };
  return {
    records,
    counts,
    kept,
    deps,
    send,
    sheet,
    connect: (on: boolean) => {
      answers = on;
    },
    deleteProduct: () => {
      gone = true;
    },
  };
}
const draftOn = (
  sheet: CountSheet,
  counted: Record<string, number>,
): CountDraft => ({
  id: "c1",
  filter: { kind: "all" },
  scope: "All",
  startedAt: "2026-01-01T00:00:00Z",
  sheet,
  counted,
  found: [],
});

describe("a count whose answer never came", () => {
  it("is sent again as it was; lines counted since are saved after it, corrections counted again", async () => {
    const s = shop({ b1: 100, b2: 100, b3: 100, b4: 100 });
    s.connect(false);
    const first = await saveCount(
      draftOn(s.sheet(), { b1: 90, b2: 100, b3: 70 }),
      "",
      s.deps,
    );
    expect(first.saved).toBe(0);
    expect(first.error).toMatchObject({ code: "OFFLINE" });
    // Kept on the device before it was sent (the page may be closed while it waits).
    expect(s.kept.at(-1)?.sent).toMatchObject({ id: "c1" });
    expect(first.draft?.sent?.lines).toHaveLength(3);

    // One more is counted; one that was saved is corrected (nobody knows it was saved).
    let draft = first.draft as CountDraft;
    draft = { ...withTyped(draft, "b4", 95, NOW), waiting: {} };
    draft = { ...withTyped(draft, "b3", 80, NOW), waiting: {} };
    s.connect(true);
    const second = await saveCount(draft, "", s.deps);
    expect(s.send.mock.calls[1][0]).toEqual(s.send.mock.calls[0][0]);
    expect(second.saved).toBe(2);
    // Its figure moved with the count itself: against the right one, by a person.
    expect(second.again).toEqual(["Seclo 20"]);
    expect(second.draft?.counted).toEqual({ b4: 95 });

    const third = await saveCount(
      withTyped(second.draft as CountDraft, "b3", 80, NOW),
      "",
      s.deps,
    );
    expect(third).toMatchObject({ draft: null, saved: 2, again: [] });
    expect(s.records).toEqual({ b1: 90, b2: 100, b3: 80, b4: 95 });
    expect(s.counts.size).toBe(2);
  });

  it("that did not reach the server either is saved by the second try, once", async () => {
    const s = shop({ b1: 100 });
    s.send.mockRejectedValueOnce(new DataError("OFFLINE", 0));
    const first = await saveCount(draftOn(s.sheet(), { b1: 90 }), "", s.deps);
    expect(s.records.b1).toBe(100);
    const second = await saveCount(first.draft as CountDraft, "", s.deps);
    expect(second).toMatchObject({ draft: null, saved: 1 });
    expect(s.records.b1).toBe(90);
  });
});

describe("a count that was refused", () => {
  it("goes under a new id, on figures read again", async () => {
    const s = shop({ b1: 100 });
    s.send.mockRejectedValueOnce(new DataError("COUNT_STALE_PULL", 409));
    const wrong = draftOn(s.sheet(), { b1: 95 });
    wrong.sheet.products[0].lines[0].expected = 100;
    const first = await saveCount(wrong, "", s.deps);
    expect(first.draft?.sent).toBeUndefined();
    expect(first.draft?.id).not.toBe("c1");
    // The figure was right after all: what was typed stands.
    expect(first.draft?.counted).toEqual({ b1: 95 });
    await saveCount(first.draft as CountDraft, "", s.deps);
    expect(s.records.b1).toBe(95);
  });

  it("for a deleted product: the product is named and leaves the draft", async () => {
    const s = shop({ b1: 100 });
    const draft = draftOn(s.sheet(), { b1: 95 });
    s.deleteProduct();
    const result = await saveCount(draft, "", s.deps);
    expect(result.gone).toEqual(["Seclo 20"]);
    expect(result.draft?.counted).toEqual({});
  });

  it("on the device is certain, but not when only the device was not ready for a repeat", async () => {
    const s = shop({ b1: 100 });
    const deps = { ...s.deps, online: false };
    s.send.mockRejectedValueOnce(new ConflictError("COUNT_OUTBOX"));
    const first = await saveCount(draftOn(s.sheet(), { b1: 95 }), "", deps);
    expect(first.draft?.sent).toBeUndefined();
    const sent = {
      id: "c1",
      asOfSyncSeq: 1,
      lines: [],
      scope: "",
      note: "",
    };
    s.send.mockRejectedValueOnce(new ConflictError("COUNT_OUTBOX"));
    const again = await saveCount(
      { ...draftOn(s.sheet(), { b1: 95 }), sent },
      "",
      deps,
    );
    expect(again.draft?.sent).toEqual(sent);
  });
});
