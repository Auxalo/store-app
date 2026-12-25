import { withSerwist } from "@serwist/turbopack";
import type { NextConfig } from "next";
import pkg from "./package.json" with { type: "json" };

const isDev = process.env.NODE_ENV !== "production";

/**
 * Content Security Policy. Pages are static (so they can be cached for offline use), which rules
 * out per-request nonces; inline scripts are therefore allowed, but nothing may load from, or send
 * data to, any other origin, and the app cannot be framed.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  env: { NEXT_PUBLIC_APP_VERSION: pkg.version },
  poweredByHeader: false,
  // Only the Docker build (self-hosting) asks for the standalone server; Vercel builds are unchanged.
  ...(process.env.DOCKER_BUILD === "1" && { output: "standalone" as const }),
  async rewrites() {
    return {
      // The pharmacy address installs as the pharmacy app (plan §3.4): its own manifest, picked by
      // the host alone (the same rule as isPharmacyHost, src/config/brand.ts), so the page stays
      // static and no function runs. "beforeFiles" because /manifest.webmanifest is itself a file of
      // the app (src/app/manifest.ts): a plain rewrite is only tried after those. Nothing else is
      // rewritten, "/" least of all (the start page and the offline fallback).
      beforeFiles: [
        {
          source: "/manifest.webmanifest",
          has: [{ type: "host" as const, value: "pharmacy\\..*" }],
          destination: "/manifest-pharmacy.webmanifest",
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return [
      {
        // The service worker must always be revalidated so updates are picked up promptly.
        source: "/serwist/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: csp },
          {
            key: "Permissions-Policy",
            value:
              "camera=(self), microphone=(), geolocation=(), payment=(), serial=(self), bluetooth=(self)",
          },
          ...(isDev
            ? []
            : [
                {
                  key: "Strict-Transport-Security",
                  value: "max-age=63072000; includeSubDomains",
                },
              ]),
        ],
      },
    ];
  },
};

export default withSerwist(nextConfig);
