import { appUrlFor, PHARMACY_ORIGIN } from "@/config/brand";
import { businessTypeOf } from "@/lib/business-type";

/**
 * The addresses the app answers on, for the sign-in server (plan §3.4): the main one
 * (BETTER_AUTH_URL) and the pharmacy one. Each is its own origin, with its own cookie.
 */

interface OriginEnv {
  BETTER_AUTH_URL?: string;
  PHARMACY_APP_URL?: string;
}

const originOf = (url: string | undefined): string | null => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};

/**
 * Origins whose requests the sign-in server accepts besides BETTER_AUTH_URL: the pharmacy address,
 * and the very address the request was sent to (same origin: the app's own page, never another
 * site). Without the second, opening the app on any other address (a Vercel preview or alias, www,
 * a typo in the variable) signed in fine but refused every sign-out, which left people stuck inside
 * the app. Requests from any other site still fail the origin check.
 */
export function trustedOriginsFor(
  request: Request | undefined,
  env: OriginEnv,
): string[] {
  const origins = new Set([PHARMACY_ORIGIN]);
  const own = originOf(env.PHARMACY_APP_URL);
  if (own) origins.add(own);
  // The address the browser was really sent to: the Host header (the framework rewrites
  // request.url to its own address), and https when a proxy says so.
  const host = request?.headers.get("host");
  if (request && host) {
    const protocol =
      request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ||
      new URL(request.url).protocol.slice(0, -1);
    origins.add(`${protocol}://${host}`);
  }
  return [...origins];
}

/**
 * The "set a new password" link of a mail, on the shop's own address: a pharmacy's opens the
 * pharmacy app when PHARMACY_APP_URL is set (and comes back to it after the server checked the
 * link); every other link stays as the sign-in server made it.
 */
export function resetLinkFor(
  link: string,
  businessType: unknown,
  env: OriginEnv,
): string {
  if (businessTypeOf(businessType) !== "pharmacy" || !env.PHARMACY_APP_URL)
    return link;
  const origin = originOf(appUrlFor(businessType, env));
  const from = new URL(link);
  if (!origin || from.origin === origin) return link;
  const to = new URL(`${from.pathname}${from.search}`, origin);
  // The server completes a path with its own address: the page to come back to is named in full.
  const back = to.searchParams.get("callbackURL");
  if (back && /^\/(?!\/)/.test(back))
    to.searchParams.set("callbackURL", `${origin}${back}`);
  return to.href;
}
