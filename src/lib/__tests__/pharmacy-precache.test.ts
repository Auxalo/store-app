import { describe, expect, it } from "vitest";
import {
  assertPrecacheSplit,
  isOldPharmacyCache,
  isPrecachePharmacyMessage,
  PRECACHE_PHARMACY_MESSAGE,
  pharmacyCacheName,
  splitPrecache,
} from "../pharmacy-precache";

const all = ["main.js", "shared.js", "expiry.js", "unclaimed.js", "app.css"];
const usedByPharmacy = ["main.js", "shared.js", "expiry.js", "not-built.js"];
const usedByCore = ["main.js", "shared.js", "app.css"];

describe("the precache split", () => {
  it("only what nothing else uses leaves the core list", () => {
    const split = splitPrecache({ all, usedByPharmacy, usedByCore });
    expect(split.pharmacy).toEqual(["expiry.js"]);
    expect(split.core).toEqual([
      "main.js",
      "shared.js",
      "unclaimed.js",
      "app.css",
    ]);
    expect(() =>
      assertPrecacheSplit({ all, usedByCore, ...split }),
    ).not.toThrow();
  });

  it("a bad split throws", () => {
    const good = splitPrecache({ all, usedByPharmacy, usedByCore });
    const check = (split: { core: string[]; pharmacy: string[] }) => () =>
      assertPrecacheSplit({ all, usedByCore, ...split });
    expect(check({ ...good, pharmacy: ["expiry.js", "main.js"] })).toThrow(
      /both lists: main\.js/,
    );
    expect(
      check({ core: good.core.slice(1), pharmacy: ["expiry.js", "main.js"] }),
    ).toThrow(/core files left out: main\.js/);
    expect(check({ ...good, pharmacy: [] })).toThrow(
      /neither list: expiry\.js/,
    );
  });

  it("the message and the cache names", () => {
    expect(isPrecachePharmacyMessage({ ...PRECACHE_PHARMACY_MESSAGE })).toBe(
      true,
    );
    for (const other of [null, "precache-pharmacy", { type: "SKIP_WAITING" }])
      expect(isPrecachePharmacyMessage(other)).toBe(false);
    expect(isOldPharmacyCache(pharmacyCacheName("a"), "b")).toBe(true);
    expect(isOldPharmacyCache(pharmacyCacheName("b"), "b")).toBe(false);
    expect(isOldPharmacyCache("pages", "b")).toBe(false);
  });
});
