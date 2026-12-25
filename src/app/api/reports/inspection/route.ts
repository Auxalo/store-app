import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverInspection } from "@/server/pharmacy-returns";

export const dynamic = "force-dynamic";

/**
 * The inspection list (online mode, plan §10): stock that has expired or is set aside for company
 * return, with the day it was set aside. Owner and manager (report.view). No costs in it.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "report.view");
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverInspection(db, await viewerFor(actor)),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
