// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBillingStore } from "@/billing/client";
import { usePreferences } from "@/stores/preferences";
import { useClockProblem, useShopToday } from "../use-batches";

/**
 * "Today" on an open screen turns over at midnight in the shop's time zone, and it must not
 * re-render the screen every minute in between (the POS mounts it several times). Switched off
 * (a grocery counter), it does not tick at all.
 */
describe("today in the shop, on screen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // 2027-07-31 23:50 in Dhaka (UTC+6).
    vi.setSystemTime(new Date("2027-07-31T17:50:00.000Z"));
    usePreferences.setState({ timeZone: "Asia/Dhaka" });
    useBillingStore.setState({ offsetMs: 0, highWater: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it("re-renders only when the day turns over", () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useShopToday();
    });
    expect(result.current).toBe("2027-07-31");
    const before = renders;
    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(renders).toBe(before);
    act(() => vi.advanceTimersByTime(6 * 60_000));
    expect(result.current).toBe("2027-08-01");
    expect(renders).toBe(before + 1);
  });

  it("switched off, it sets no timer", () => {
    renderHook(() => {
      useShopToday(false);
      return useClockProblem(false);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
