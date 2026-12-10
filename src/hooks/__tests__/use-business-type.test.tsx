// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { readProfile, writeProfile } from "@/auth/session-cache";
import { getLocalDb } from "@/db/local/db";
import { BUSINESS_TYPE_SETTING_KEY } from "@/lib/business-type";
import { useBusinessType, useKnownBusinessType } from "../use-business-type";

/**
 * A shop that switched to pharmacy on this device, while the cached profile still says retail (it
 * was cached before the switch). A screen that decides something once (a new product's unit) must
 * wait for the shop's own setting, and the cache must catch up so the next start is right too.
 */
describe("the kind of shop", () => {
  it("is unknown until the device's own setting is read, then follows it and updates the cache", async () => {
    writeProfile({
      userId: "u1",
      name: "Owner",
      username: "owner",
      role: "owner",
      storeId: "s1",
      businessType: "retail",
      cachedAt: 0,
    });
    await getLocalDb().settings.put({
      id: BUSINESS_TYPE_SETTING_KEY,
      key: BUSINESS_TYPE_SETTING_KEY,
      value: "pharmacy",
      storeId: "s1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      updatedBy: "u1",
      deviceId: "d1",
      version: 1,
      deletedAt: null,
    } as never);

    const seen: unknown[] = [];
    const known = renderHook(() => {
      const value = useKnownBusinessType();
      seen.push(value);
      return value;
    });
    await waitFor(() => expect(known.result.current).toBe("pharmacy"));
    // The first render cannot see the device database yet: never "retail" from the stale cache.
    expect(seen[0]).toBeUndefined();
    expect(seen).not.toContain("retail");

    // The quick read follows the setting too, and the cache now says pharmacy.
    const quick = renderHook(() => useBusinessType());
    await waitFor(() => expect(quick.result.current).toBe("pharmacy"));
    expect(readProfile()?.businessType).toBe("pharmacy");
  });
});
