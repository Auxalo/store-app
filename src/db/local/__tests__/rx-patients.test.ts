import { afterEach, describe, expect, it } from "vitest";
import {
  deviceMaySeePatients,
  notePatientViewer,
  resetPatientViewer,
  rxRecordOnDevice,
} from "../rx-patients";

/**
 * Patients on a shared counter follow the person working now (plan §8.5): a cashier taking over
 * hides them, the lock screen sees none arrive, and a stripped copy never erases one the device
 * holds for someone who may see it.
 */

afterEach(() => resetPatientViewer());

const full = { id: "s:rx", patient: { name: "Rahim", age: 40 } };
const stripped = { id: "s:rx", patient: { name: "" }, patientHidden: true };

describe("who works now", () => {
  it("a cashier's first unlock hides; an owner's shows; the lock screen changes nothing", () => {
    expect(deviceMaySeePatients()).toBe(false);
    expect(notePatientViewer(null)).toBeNull();
    expect(notePatientViewer(false)).toBe("hide");
    expect(notePatientViewer(false)).toBeNull();
    expect(notePatientViewer(true)).toBe("show");
    expect(deviceMaySeePatients()).toBe(true);
    // Locked: nothing arrives with patients, and nothing is hidden or fetched.
    expect(notePatientViewer(null)).toBeNull();
    expect(deviceMaySeePatients()).toBe(false);
    // The same owner unlocks again: nothing to do.
    expect(notePatientViewer(true)).toBeNull();
    expect(deviceMaySeePatients()).toBe(true);
    // A cashier after the lock: hidden.
    notePatientViewer(null);
    expect(notePatientViewer(false)).toBe("hide");
  });
});

describe("a record as the device keeps it", () => {
  it("stripped for someone who may not see patients", () => {
    expect(rxRecordOnDevice(full, undefined, false)).toEqual(stripped);
    expect(rxRecordOnDevice(stripped, full, false)).toEqual(stripped);
  });

  it("a stripped copy keeps the patient the device holds for an owner", () => {
    expect(rxRecordOnDevice({ ...stripped, voided: true }, full, true)).toEqual(
      { ...full, voided: true },
    );
    // Nothing held: it stays stripped (fetched again later).
    expect(rxRecordOnDevice(stripped, undefined, true)).toEqual(stripped);
    expect(rxRecordOnDevice(stripped, stripped, true)).toEqual(stripped);
    expect(rxRecordOnDevice(full, stripped, true)).toEqual(full);
  });
});
