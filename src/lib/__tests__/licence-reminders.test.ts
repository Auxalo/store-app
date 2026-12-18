import { describe, expect, it } from "vitest";
import {
  licenceReminders,
  licenceStage,
  pharmacistChangeNotices,
} from "../licence-reminders";

describe("licence reminders", () => {
  it("stages at 90 / 60 / 30 / 7 days, then expired", () => {
    expect(licenceStage(120)).toBeNull();
    expect(licenceStage(91)).toBeNull();
    expect(licenceStage(90)).toBe(90);
    expect(licenceStage(61)).toBe(90);
    expect(licenceStage(60)).toBe(60);
    expect(licenceStage(30)).toBe(30);
    expect(licenceStage(8)).toBe(30);
    expect(licenceStage(7)).toBe(7);
    expect(licenceStage(0)).toBe(7);
    expect(licenceStage(-1)).toBe("expired");
  });

  it("drug and DNC licences, only when due", () => {
    expect(
      licenceReminders(
        { drugLicenceExpiry: "2027-02-01", dncLicenceExpiry: "2026-12-10" },
        "2026-12-17",
      ),
    ).toEqual([
      { licence: "drug", expiry: "2027-02-01", daysLeft: 46, stage: 60 },
      { licence: "dnc", expiry: "2026-12-10", daysLeft: -7, stage: "expired" },
    ]);
    expect(
      licenceReminders(
        { drugLicenceExpiry: "2028-01-01", dncLicenceExpiry: null },
        "2026-12-17",
      ),
    ).toEqual([]);
  });
});

describe("pharmacist changes", () => {
  it("joined or left within 7 days: tell DGDA by the 7th day", () => {
    const notices = pharmacistChangeNotices(
      {
        pharmacists: [
          {
            name: "Rahim",
            regNo: "B-1",
            grade: "B",
            from: "2024-01-01",
            to: "2026-12-12",
          },
          { name: "Karim", regNo: "A-9", grade: "A", from: "2026-12-13" },
          { name: "Old", regNo: "", grade: "C", from: "2026-12-01" },
          { name: "Later", regNo: "", grade: "C", from: "2026-12-20" },
        ],
      },
      "2026-12-17",
    );
    expect(notices).toEqual([
      {
        name: "Rahim",
        change: "left",
        date: "2026-12-12",
        reportBy: "2026-12-19",
        daysLeft: 2,
      },
      {
        name: "Karim",
        change: "joined",
        date: "2026-12-13",
        reportBy: "2026-12-20",
        daysLeft: 3,
      },
    ]);
  });
});
