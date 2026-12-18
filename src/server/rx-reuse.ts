import type { Db } from "mongodb";
import type { RxPatient } from "@/lib/rx";

/**
 * Whether a prescription (its reuse key, src/lib/rx.ts rxKeyOf) was used on a live sale of this
 * shop: the online counter's check, so a reused psychotropic prescription warns online as it does
 * offline (a narcotic's is refused by the sale itself). Only narcotic and psychotropic records keep
 * a key. One indexed read; says nothing else of the record.
 */
export async function rxKeyUsed(
  db: Db,
  storeId: string,
  key: string,
): Promise<boolean> {
  const found = await db
    .collection("rxRecords")
    .findOne(
      { storeId, rxKey: key, voided: { $ne: true } },
      { projection: { _id: 1 } },
    );
  return !!found;
}

/**
 * The patients of these prescriptions of the shop (for a device that keeps them without, when
 * someone who may see patients works on it: the caller checks that). Only the id and the patient.
 */
export async function rxPatientsOf(
  db: Db,
  storeId: string,
  ids: string[],
): Promise<Array<{ id: string; patient: RxPatient }>> {
  if (ids.length === 0) return [];
  const docs = await db
    .collection<{ _id: string; patient?: RxPatient }>("rxRecords")
    .find(
      { _id: { $in: [...new Set(ids)] }, storeId },
      { projection: { patient: 1 } },
    )
    .toArray();
  return docs
    .filter((d) => !!d.patient)
    .map((d) => ({ id: d._id, patient: d.patient as RxPatient }));
}
