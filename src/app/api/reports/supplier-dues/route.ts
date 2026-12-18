import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { viewerFor } from "@/server/data/http";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverSupplierDues } from "@/server/supplier-dues";

export const dynamic = "force-dynamic";

/**
 * What the shop owes each supplier and by when (online mode, src/reports/supplier-dues.ts): "due
 * in 5 days", "overdue". Whoever sees the suppliers (purchase.manage).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "purchase.manage");
    const { db } = await getSyncDeps();
    return NextResponse.json(
      await serverSupplierDues(db, await viewerFor(actor)),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
