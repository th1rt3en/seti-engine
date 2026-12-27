import { readFileSync } from "node:fs";
import type { NextConfig } from "next";

// The headers of every page, all enforced. Next.js needs inline scripts and styles, so the content security policy allows them.
// The headers are fixed when the site is built, where the variables of wrangler.toml are not in the environment: the address of the game Worker is read from
// that file too. Without it the policy would block the connection of every game.
const deployed = [...readFileSync("wrangler.toml", "utf8").matchAll(/^WORKER(?:_WS)?_URL = "([^"]+)"/gm)].map((m) => m[1]);
if (deployed.length !== 2) throw new Error("wrangler.toml must name WORKER_URL and WORKER_WS_URL (the content security policy needs them)");
const workerOrigins = [process.env.NEXT_PUBLIC_WORKER_WS_URL, process.env.WORKER_WS_URL, process.env.WORKER_URL, ...deployed].filter(
  (u): u is string => !!u,
);
const policy = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  `connect-src 'self' ${workerOrigins.join(" ")}`.trim(),
].join("; ");
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "Content-Security-Policy", value: policy },
];

const config: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // The workspace package is TypeScript source.
  transpilePackages: ["@seti/protocol"],
  serverExternalPackages: ["node:sqlite"],
  poweredByHeader: false,
  // Images are served as they are (webp files in public/assets); the optimizer needs the native sharp module, which a Worker cannot load.
  images: { unoptimized: true },
};

export default config;
