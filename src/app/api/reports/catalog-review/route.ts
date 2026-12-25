import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { serverCatalogReview } from "@/server/pharmacy-info";

export const dynamic = "force-dynamic";

/**
 * The "not in catalog" review list (online mode, plan §10): `{ rows: CatalogReviewRow[] }`, custom
 * medicines nobody checked and medicines cashiers added at the counter, newest first. For people
 * who may edit products: linking or approving one is a `medicine.update`.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "product.edit");
    const { db } = await getSyncDeps();
    return NextResponse.json(await serverCatalogReview(db, actor.storeId));
  } catch (error) {
    return errorResponse(error);
  }
}
