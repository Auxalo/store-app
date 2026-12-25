import { NextResponse } from "next/server";
import * as z from "zod";
import { getSyncDeps } from "@/server/deps";
import { requireDevice } from "@/server/device-request";
import { errorResponse } from "@/server/http";
import { deviceCanSeePatients } from "@/server/patient-access";
import { rxPatientsOf } from "@/server/rx-reuse";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  ids: z.array(z.string().min(1).max(200)).max(200),
});

/**
 * The patients of some prescriptions this device keeps without them (src/db/local/rx-patients.ts),
 * for someone who may see patients (the person the server sees working on this device: their PIN
 * unlock, or the signed-in account in a shop without PINs). Anyone else: `allowed: false`, nothing.
 */
export async function POST(request: Request) {
  try {
    const { db } = await getSyncDeps();
    const device = await requireDevice(request, db, "read");
    const { ids } = bodySchema.parse(await request.json());
    if (!(await deviceCanSeePatients(db, request, device)))
      return NextResponse.json({ allowed: false, patients: [] });
    return NextResponse.json({
      allowed: true,
      patients: await rxPatientsOf(db, device.storeId, ids),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
