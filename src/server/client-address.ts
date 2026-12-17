/**
 * The caller's address, for per-address rate limits (signup, the public catalog). Only what the
 * platform's proxy writes counts: `x-real-ip` (set by the proxy, replacing anything the client
 * sent), else the LAST `x-forwarded-for` entry (the one the nearest proxy appended). The first
 * entry is whatever the client chose to send, so a limit keyed on it is never reached.
 */
export function clientAddress(request: Request): string {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const forwarded = request.headers
    .get("x-forwarded-for")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return forwarded?.at(-1) || "?";
}
