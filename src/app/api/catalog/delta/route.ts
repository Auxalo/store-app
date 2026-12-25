import { getDb } from "@/db/server/mongo";
import { deltaResponse } from "@/server/catalog/serve";
import { errorResponse } from "@/server/http";

export const dynamic = "force-dynamic";
// At most a few thousand rows, remembered once worked out.
export const maxDuration = 15;

/**
 * What changed in the medicine catalog since version `?since=N` (plan §4.3, Phase 5), for a device
 * at most 6 versions behind; else `{ full: true }`: download the snapshot. Public, 60 a minute per
 * address, never cached (see src/server/catalog/serve.ts).
 */
export async function GET(request: Request) {
  try {
    return await deltaResponse(await getDb(), request);
  } catch (error) {
    return errorResponse(error);
  }
}
