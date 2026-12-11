import { NextResponse } from "next/server";
import { MIN_APP_VERSION, MIN_BATCH_APP_VERSION } from "@/lib/app-version";
import { pushRequestSchema } from "@/schemas/sync";
import { getSyncDeps } from "@/server/deps";
import { requireDevice } from "@/server/device-request";
import {
  compareVersions,
  errorResponse,
  HttpError,
  readJson,
} from "@/server/http";
import { checkBatchAppVersion, UpgradeRequiredError } from "@/server/sync/pull";
import { handlePush } from "@/server/sync/push";

export const dynamic = "force-dynamic";

/** Applies a batch of queued operations. Safe to call repeatedly with the same operations. */
export async function POST(request: Request) {
  try {
    const deps = await getSyncDeps();
    const device = await requireDevice(request, deps.db, "write");

    const body = pushRequestSchema.parse(await readJson(request));
    if (body.deviceId !== device.deviceId)
      throw new HttpError(403, "DEVICE_MISMATCH");
    if (compareVersions(body.appVersion, MIN_APP_VERSION) < 0)
      throw new HttpError(426, "UPGRADE_REQUIRED");
    // A shop that uses batches takes work only from an app that understands them. Only an older app
    // costs the extra read of the shop's flags; a current one is never held up by it.
    if (compareVersions(body.appVersion, MIN_BATCH_APP_VERSION) < 0)
      checkBatchAppVersion(
        await deps.db
          .collection<{
            _id: string;
            usesBatches?: boolean;
            hasPharmacyData?: boolean;
          }>("stores")
          .findOne(
            { _id: device.storeId },
            { projection: { usesBatches: 1, hasPharmacyData: 1 } },
          ),
        body.appVersion,
      );

    return NextResponse.json(await handlePush(deps, device, body));
  } catch (error) {
    return errorResponse(
      error instanceof UpgradeRequiredError
        ? new HttpError(426, "UPGRADE_REQUIRED")
        : error,
    );
  }
}
