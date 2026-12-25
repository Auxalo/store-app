import { NextResponse } from "next/server";
import * as z from "zod";
import { requireActor } from "@/server/actor-request";
import { getSyncDeps } from "@/server/deps";
import { errorResponse } from "@/server/http";
import { rxKeyUsed } from "@/server/rx-reuse";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  key: z.string().regex(/^rk_[a-z0-9]{1,40}$/i),
});

/**
 * `?key=rk_…`: was this prescription used on a live sale of the shop? (online counter, plan §8.5:
 * a psychotropic's reuse warns, with the "মাসিক / রিপিট" chip). Anyone who may sell.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireActor(request, "sale.create");
    const { key } = querySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const { db } = await getSyncDeps();
    return NextResponse.json({ used: await rxKeyUsed(db, actor.storeId, key) });
  } catch (error) {
    return errorResponse(error);
  }
}
