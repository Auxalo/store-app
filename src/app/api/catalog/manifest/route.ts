import { getDb } from "@/db/server/mongo";
import { manifestResponse } from "@/server/catalog/serve";
import { errorResponse } from "@/server/http";

export const dynamic = "force-dynamic";
// A small request: stop it early rather than let it hold a function instance.
export const maxDuration = 10;

/**
 * The medicine catalog's current version and its chunks (plan §4.3). Public registry data: no
 * sign-in, 60 a minute per address, never cached (see src/server/catalog/serve.ts).
 */
export async function GET(request: Request) {
  try {
    return await manifestResponse(await getDb(), request);
  } catch (error) {
    return errorResponse(error);
  }
}
