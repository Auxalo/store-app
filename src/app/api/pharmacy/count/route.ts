import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { countInfo } from "@/server/count-devices";
import { getSyncDeps } from "@/server/deps";
import { checkDevice } from "@/server/devices";
import { errorResponse } from "@/server/http";

export const dynamic = "force-dynamic";

/**
 * Before a full stock count (plan §9.5): the devices that have not sent anything for 30 minutes
 * (their sales may be missing), what was counted within the last 24 hours, and the latest counts
 * with their flags. The device asking is left out. Whoever may adjust stock (stock.adjust).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "stock.adjust");
    const { db } = await getSyncDeps();
    const current = await checkDevice(db, request.headers.get("cookie"));
    return NextResponse.json(
      await countInfo(
        db,
        actor.storeId,
        current.ok && current.device.storeId === actor.storeId
          ? current.device.deviceId
          : undefined,
      ),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
