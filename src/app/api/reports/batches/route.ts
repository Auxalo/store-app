import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { serverBatchReports } from "@/server/batch-reports";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";

export const dynamic = "force-dynamic";

/**
 * The pharmacy's stock reports (online mode): expiry by month, stock value at cost and at MRP,
 * stock problems and flagged sales. Costs are 0 for someone who may not see them.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "report.view");
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverBatchReports(db, await viewerFor(actor)),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
