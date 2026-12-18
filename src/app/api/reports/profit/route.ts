import { NextResponse } from "next/server";
import { profitParamsSchema } from "@/reports/registers";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverProfit } from "@/server/pharmacy-reports";

export const dynamic = "force-dynamic";

const MAX_DAYS = 366;

/**
 * Revenue, discount, cost and margin by company or product for a period (online mode; plan §10):
 * `?by=company|product&from=YYYY-MM-DD&to=YYYY-MM-DD`. The same rows the device builds offline.
 * Only for people who may see profit (profit.view).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "profit.view");
    const params = profitParamsSchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (
      (Date.parse(params.to) - Date.parse(params.from)) / 86_400_000 >
      MAX_DAYS
    )
      return NextResponse.json({ code: "RANGE_TOO_LARGE" }, { status: 400 });
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverProfit(db, await viewerFor(actor), params),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
