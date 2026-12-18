import type { RxPatient } from "@/lib/rx";
import type { StoreDB } from "./db";
import { getMeta, setMeta } from "./meta";
import type { RxRecord } from "./types";

/**
 * Patients on this device's prescriptions (plan §8.5, RX_PATIENT_PERMISSION). The device's copy is
 * shared by everyone who works on it, so what it holds follows the person working NOW, not whoever
 * was unlocked when a record arrived:
 * - while someone who may not see patients works (or nobody is unlocked yet), every record is kept
 *   without its patient (`patientHidden`), whether it was made here, pulled or sent back by a push;
 * - when such a person takes over, the patients already on the device are removed;
 * - when someone who may see patients works and the server is reachable, the patients of the
 *   records kept without them are fetched again (restorePatientsOnDevice), so the offline registers
 *   show what the online ones do. The `rxPatientsHidden` meta flag says there may be some, so
 *   nothing is scanned otherwise.
 * A patient never changes once written, so a stripped copy from the server never erases one the
 * device holds for someone allowed to see it.
 */

/** Whether the last person to work here may see patients (null: nobody has worked here yet). */
let lastMaySee: boolean | null = null;
/** Someone is working now (not the lock screen). */
let present = false;

/** May the person working on this device now see patients? (False while locked.) */
export const deviceMaySeePatients = () => present && lastMaySee === true;

/**
 * Who works now: whether they may see patients, or null for the lock screen (nobody; what the
 * device holds stays as it is, and nothing arrives with patients meanwhile). Says what to do:
 * "hide" (someone who may not see them took over), "show" (someone who may: fetch them again), or
 * null (nothing changed).
 */
export function notePatientViewer(
  maySee: boolean | null,
): "hide" | "show" | null {
  if (maySee === null) {
    present = false;
    return null;
  }
  present = true;
  if (maySee === lastMaySee) return null;
  lastMaySee = maySee;
  return maySee ? "show" : "hide";
}

/** For tests: back to "nobody has worked here". */
export function resetPatientViewer() {
  lastMaySee = null;
  present = false;
}

type RxDoc = Record<string, unknown> & {
  patient?: RxPatient | null;
  patientHidden?: boolean;
};

const hidden = <D extends RxDoc>(doc: D): D => ({
  ...doc,
  patient: { name: "" },
  patientHidden: true,
});

/**
 * An Rx record as this device keeps it: stripped while the person working may not see patients;
 * otherwise the incoming one, with the patient this device already holds when the incoming copy
 * came without it.
 */
export function rxRecordOnDevice<D extends RxDoc>(
  incoming: D,
  local: RxDoc | undefined,
  maySee: boolean,
): D {
  if (!maySee) return incoming.patientHidden ? incoming : hidden(incoming);
  if (
    incoming.patientHidden &&
    local &&
    !local.patientHidden &&
    local.patient
  ) {
    const { patientHidden: _hidden, ...rest } = incoming;
    return { ...rest, patient: local.patient } as D;
  }
  return incoming;
}

/** Notes that the device now keeps a record without its patient (inside the writer's transaction). */
export async function noteHiddenPatient(db: StoreDB) {
  if (!(await getMeta(db, "rxPatientsHidden")))
    await setMeta(db, "rxPatientsHidden", true);
}

/** Removes the patients from every record on this device (someone who may not see them took over). */
export async function hidePatientsOnDevice(db: StoreDB): Promise<number> {
  return db.transaction("rw", db.rxRecords, db.syncMeta, async () => {
    const changed = await db.rxRecords
      .filter((r) => !r.patientHidden)
      .modify((r) => {
        r.patient = { name: "" };
        r.patientHidden = true;
      });
    if (changed > 0) await noteHiddenPatient(db);
    return changed;
  });
}

/** What the server answers for the patients of some records (src/app/api/sync/rx-patients). */
export interface RxPatientsAnswer {
  /** False: the person the server sees working may not see patients (nothing is sent). */
  allowed: boolean;
  patients: Array<{ id: string; patient: RxPatient }>;
}

const CHUNK = 200;

/**
 * Fetches the patients of the records this device keeps without them, for someone who may see
 * them (nothing is asked otherwise, nor when the device holds none). Stops at a refusal (the server
 * sees someone else working: asked again on a later cycle). Never throws.
 */
export async function restorePatientsOnDevice(
  db: StoreDB,
  fetchPatients: (ids: string[]) => Promise<RxPatientsAnswer>,
): Promise<number> {
  if (!deviceMaySeePatients()) return 0;
  try {
    if (!(await getMeta(db, "rxPatientsHidden"))) return 0;
    // Cleared first: a record stripped while this runs sets it again.
    await setMeta(db, "rxPatientsHidden", false);
    const ids = (await db.rxRecords
      .filter((r) => r.patientHidden === true)
      .primaryKeys()) as string[];
    let restored = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const answer = await fetchPatients(ids.slice(i, i + CHUNK));
      if (!answer.allowed || !deviceMaySeePatients()) {
        await setMeta(db, "rxPatientsHidden", true);
        return restored;
      }
      restored += await db.transaction(
        "rw",
        db.rxRecords,
        db.syncMeta,
        async () => {
          // Someone who may not see them took over meanwhile: keep nothing.
          if (!deviceMaySeePatients()) return 0;
          let n = 0;
          for (const { id, patient } of answer.patients) {
            const record = await db.rxRecords.get(id);
            if (!record?.patientHidden) continue;
            const { patientHidden: _hidden, ...rest } = record;
            await db.rxRecords.put({ ...rest, patient } as RxRecord);
            n++;
          }
          return n;
        },
      );
    }
    return restored;
  } catch {
    await setMeta(db, "rxPatientsHidden", true).catch(() => undefined);
    return 0;
  }
}
