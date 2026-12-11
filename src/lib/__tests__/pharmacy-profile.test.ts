import { describe, expect, it } from "vitest";
import {
  EMPTY_PHARMACY_PROFILE,
  pharmacistOn,
  pharmacyProfileOf,
} from "../business-type";

describe("pharmacy profile", () => {
  it("anything missing or broken reads as empty", () => {
    expect(pharmacyProfileOf(undefined)).toEqual(EMPTY_PHARMACY_PROFILE);
    expect(
      pharmacyProfileOf({ accreditation: "gold", drugLicenceExpiry: "soon" }),
    ).toEqual(EMPTY_PHARMACY_PROFILE);
  });

  it("keeps the licences and the valid pharmacists", () => {
    const profile = pharmacyProfileOf({
      drugLicenceNo: "DL-123",
      accreditation: "model_pharmacy",
      pharmacists: [
        {
          name: "Rahim",
          regNo: "B-1",
          grade: "B",
          from: "2025-01-01",
          to: "2026-06-30",
        },
        { name: "Karim", regNo: "A-9", grade: "A", from: "2026-07-01" },
        { name: "", grade: "A", from: "2026-01-01" },
        { name: "X", grade: "D", from: "2026-01-01" },
      ],
    });
    expect(profile.drugLicenceNo).toBe("DL-123");
    expect(profile.accreditation).toBe("model_pharmacy");
    expect(profile.pharmacists.map((p) => p.name)).toEqual(["Rahim", "Karim"]);
    expect(pharmacistOn(profile, "2026-03-01")?.name).toBe("Rahim");
    expect(pharmacistOn(profile, "2026-12-11")?.name).toBe("Karim");
    expect(pharmacistOn(profile, "2024-12-31")).toBeNull();
  });
});
