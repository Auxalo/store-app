import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverMoneyStuck } from "@/server/pharmacy-returns";

export const dynamic = "force-dynamic";

/**
 * "আটকে থাকা টাকা" (online mode, plan §9.3): what the companies still owe for returns not settled
 * yet, by company and by age. Whoever buys stock (purchase.manage).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "purchase.manage");
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverMoneyStuck(db, await viewerFor(actor)),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
