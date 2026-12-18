import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverTodaysOrder } from "@/server/pharmacy-orders";

export const dynamic = "force-dynamic";

/**
 * "আজকের অর্ডার" (today's order, online mode, plan §7.6): the reorder list, the short list's rows
 * still wanted, the suppliers by company, and the order grouped by company (src/lib/reorder.ts).
 * Whoever orders stock (purchase.manage). No costs in it.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "purchase.manage");
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverTodaysOrder(db, await viewerFor(actor)),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
