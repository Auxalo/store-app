import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverTurnover } from "@/server/pharmacy-info";

export const dynamic = "force-dynamic";

/**
 * Turnover by month for "Turnover vs VAT lines" (online mode, plan §1.2 and §10; information only):
 * `{ today, months: [{ month, turnover }] }`, the last 23 months. Owner and manager (report.view).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "report.view");
    const { db } = await getSyncDeps();
    return NextResponse.json(await serverTurnover(db, await viewerFor(actor)));
  } catch (error) {
    return errorResponse(error);
  }
}
