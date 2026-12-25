import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverCompanyReturns } from "@/server/pharmacy-returns";

export const dynamic = "force-dynamic";

/**
 * The company-return builder (online mode, plan §9.3): expired and near-expiry batches by
 * manufacturer, each with the supplier who takes them back. Whoever buys stock (purchase.manage).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "purchase.manage");
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverCompanyReturns(db, await viewerFor(actor)),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
