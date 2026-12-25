import { NextResponse } from "next/server";
import * as z from "zod";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverLosses } from "@/server/pharmacy-returns";

export const dynamic = "force-dynamic";

const MAX_DAYS = 731;

const day = z.iso.date();
const querySchema = z.object({ from: day, to: day });

/**
 * The expired / damaged register of a period (online mode, plan §10): `?from=YYYY-MM-DD&to=
 * YYYY-MM-DD`: write-offs, discarded customer returns and company returns. Owner and manager
 * (report.view); costs are 0 for someone who may not see them.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "report.view");
    const range = querySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if ((Date.parse(range.to) - Date.parse(range.from)) / 86_400_000 > MAX_DAYS)
      return NextResponse.json({ code: "RANGE_TOO_LARGE" }, { status: 400 });
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverLosses(db, await viewerFor(actor), range),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
