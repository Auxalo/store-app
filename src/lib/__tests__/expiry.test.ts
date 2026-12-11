import { describe, expect, it } from "vitest";
import {
  addDays,
  clockProblem,
  daysLeft,
  expiryState,
  formatExpiry,
  isExpired,
  NO_EXPIRY,
  parseExpiry,
  todayYmd,
} from "../expiry";

const exp = (input: string, extra: { useBefore?: boolean } = {}) =>
  parseExpiry(input, { kind: "expiry", today: "2026-12-11", ...extra });

describe("parseExpiry", () => {
  it("reads every printed form of 07/27 as the last day of July 2027", () => {
    for (const input of [
      "0727",
      "07/27",
      "7/2027",
      "07-27",
      "07 2027",
      "072027",
      "JUL 27",
      "jul-2027",
      "JULY 2027",
      "EXP: JUL-27",
      "Exp. 07/27",
      "০৭/২৭",
      "2027-07",
    ])
      expect(exp(input), input).toBe("2027-07-31");
  });

  it("takes full dates day first", () => {
    expect(exp("31/07/2027")).toBe("2027-07-31");
    expect(exp("5.3.2028")).toBe("2028-03-05");
    expect(exp("2027-07-15")).toBe("2027-07-15");
    expect(exp("31/02/2027")).toEqual({ error: "day" });
  });

  it("knows leap years", () => {
    expect(exp("02/28")).toBe("2028-02-29");
    expect(exp("02/27")).toBe("2027-02-28");
  });

  it("a manufacturing date is the first of the month", () => {
    expect(parseExpiry("MFG 03/26", { kind: "mfg", today: "2026-12-11" })).toBe(
      "2026-03-01",
    );
  });

  it("use before means the last day of the month before", () => {
    expect(exp("07/27", { useBefore: true })).toBe("2027-06-30");
    expect(exp("01/27", { useBefore: true })).toBe("2026-12-31");
    expect(exp("01/08/2027", { useBefore: true })).toBe("2027-07-31");
  });

  it("refuses month 13, garbage and dates more than 15 years ahead", () => {
    expect(exp("13/27")).toEqual({ error: "month" });
    expect(exp("00/27")).toEqual({ error: "month" });
    expect(exp("")).toEqual({ error: "empty" });
    expect(exp("abc")).toEqual({ error: "format" });
    expect(exp("FOO 27")).toEqual({ error: "format" });
    expect(exp("12/2041")).toEqual({ error: "tooFar" });
    expect(exp("11/2041")).toBe("2041-11-30");
  });
});

describe("today and expired, in the store's time zone", () => {
  it("an expiry of 2027-07-31 sells until 23:59 Dhaka, whatever the device's zone", () => {
    const before = Date.parse("2027-07-31T23:59:00+06:00");
    const after = Date.parse("2027-08-01T00:00:00+06:00");
    expect(todayYmd("Asia/Dhaka", before)).toBe("2027-07-31");
    expect(todayYmd("Asia/Dhaka", after)).toBe("2027-08-01");
    // In UTC both instants are still 31 July: the device's zone must not be used.
    expect(new Date(after).toISOString().slice(0, 10)).toBe("2027-07-31");
    expect(isExpired("2027-07-31", todayYmd("Asia/Dhaka", before))).toBe(false);
    expect(isExpired("2027-07-31", todayYmd("Asia/Dhaka", after))).toBe(true);
  });

  it("counts calendar days", () => {
    expect(daysLeft("2027-07-31", "2027-07-31")).toBe(0);
    expect(daysLeft("2027-08-01", "2027-07-31")).toBe(1);
    expect(daysLeft("2027-07-30", "2027-07-31")).toBe(-1);
    expect(daysLeft("2028-03-01", "2028-02-28")).toBe(2);
    expect(daysLeft(NO_EXPIRY, "2027-07-31")).toBe(Number.POSITIVE_INFINITY);
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
  });

  it("states and the printed form", () => {
    expect(expiryState("2027-01-01", "2027-01-02")).toBe("expired");
    expect(expiryState("2027-04-01", "2027-01-01")).toBe("near");
    expect(expiryState("2027-04-02", "2027-01-01")).toBe("ok");
    expect(expiryState(NO_EXPIRY, "2027-01-01")).toBe("none");
    expect(formatExpiry("2027-07-31")).toBe("07/27");
    expect(formatExpiry(NO_EXPIRY)).toBe("");
  });
});

describe("clockProblem", () => {
  const server = Date.parse("2026-12-11T10:00:00Z");
  it("a clock turned back more than an hour", () => {
    expect(
      clockProblem({
        nowMs: server - 2 * 3_600_000,
        lastServerTimeMs: server,
        clockOffsetMs: 0,
      }),
    ).toBe("behind");
    expect(
      clockProblem({
        nowMs: server - 30 * 60_000,
        lastServerTimeMs: server,
        clockOffsetMs: 0,
      }),
    ).toBeNull();
  });

  it("a clock more than a day off", () => {
    expect(
      clockProblem({
        nowMs: server - 2 * 86_400_000,
        lastServerTimeMs: server,
        clockOffsetMs: 2 * 86_400_000,
      }),
    ).toBe("skew");
    expect(
      clockProblem({ nowMs: server, lastServerTimeMs: 0, clockOffsetMs: 0 }),
    ).toBeNull();
  });
});
