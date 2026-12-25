import { NextResponse } from "next/server";
import * as z from "zod";
import { getSyncDeps } from "@/server/deps";
import { requireDevice } from "@/server/device-request";
import { errorResponse, HttpError } from "@/server/http";
import { deviceCanSeePatients } from "@/server/patient-access";
import { billingStamp } from "@/server/shop-status";
import { handlePull, UpgradeRequiredError } from "@/server/sync/pull";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  /** The app's version. A shop that uses batches is only sent to an app that reads them. */
  v: z.string().max(40).optional(),
});

/** Returns changes made by any device after `cursor`, and the shop's billing. */
export async function GET(request: Request) {
  try {
    const { db } = await getSyncDeps();
    const device = await requireDevice(request, db, "read");

    const query = querySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const [page, billing] = await Promise.all([
      // An app that does not say its version is an old one (from before batches).
      handlePull(
        db,
        device.storeId,
        query.cursor,
        query.limit,
        query.v ?? "0.0.0",
        // Prescriptions keep their patients only for someone who may see them (asked only when
        // the page has any).
        { canSeePatients: () => deviceCanSeePatients(db, request, device) },
      ),
      billingStamp(db, device.storeId),
    ]);
    return NextResponse.json({ ...page, billing });
  } catch (error) {
    return errorResponse(
      error instanceof UpgradeRequiredError
        ? new HttpError(426, "UPGRADE_REQUIRED")
        : error,
    );
  }
}
