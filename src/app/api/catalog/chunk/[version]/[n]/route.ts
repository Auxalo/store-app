import { getDb } from "@/db/server/mongo";
import { chunkResponse } from "@/server/catalog/serve";
import { errorResponse } from "@/server/http";

export const dynamic = "force-dynamic";
// A chunk is about 100 KB: stop early rather than let a stuck request hold an instance.
export const maxDuration = 15;

/**
 * One chunk of a catalog version: gzipped NDJSON, immutable (cached for a year), checked by the
 * device against the manifest's sha256 (see src/server/catalog/serve.ts).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ version: string; n: string }> },
) {
  try {
    const { version, n } = await params;
    return await chunkResponse(await getDb(), request, version, n);
  } catch (error) {
    return errorResponse(error);
  }
}
