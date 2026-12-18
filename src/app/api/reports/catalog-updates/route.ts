import { NextResponse } from "next/server";
import { requireActor } from "@/server/actor-request";
import { serverCatalogUpdates } from "@/server/catalog-updates";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";

export const dynamic = "force-dynamic";

/**
 * The shop's catalog update badges (online mode): `{ updates: CatalogUpdateRow[] }`, one per stocked
 * medicine whose brand, box count or strip size changed upstream since the shop last saw it. For
 * people who may edit products (accepting one is a `medicine.update`).
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "product.edit");
    const { db } = await getSyncDeps();
    return NextResponse.json({
      updates: await serverCatalogUpdates(db, actor.storeId),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
