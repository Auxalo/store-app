import { NextResponse } from "next/server";
import { registerParamsSchema } from "@/reports/registers";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverRegister } from "@/server/pharmacy-reports";

export const dynamic = "force-dynamic";

/** The longest period one register covers (records are kept at least 2 years). */
const MAX_DAYS = 731;

/**
 * A pharmacy register for a period (online mode; plan §10): `?kind=antibiotic|dispensing|
 * controlled|purchase&from=YYYY-MM-DD&to=YYYY-MM-DD[&productId=…]`. The same rows the device
 * builds offline (src/reports/registers-local.ts). Owner and manager (report.view).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "report.view");
    const params = registerParamsSchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (
      (Date.parse(params.to) - Date.parse(params.from)) / 86_400_000 >
      MAX_DAYS
    )
      return NextResponse.json({ code: "RANGE_TOO_LARGE" }, { status: 400 });
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverRegister(db, await viewerFor(actor), params),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
