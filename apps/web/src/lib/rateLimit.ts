// The rate limits of Cloudflare (the bindings `ratelimits` of wrangler.toml). Outside Cloudflare (development, tests) there is no binding and no limit.
import { getCloudflareContext } from "@opennextjs/cloudflare";

export interface RateLimit {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}

function bound(name: string): RateLimit | undefined {
  try {
    return (getCloudflareContext().env as Record<string, unknown>)[name] as RateLimit | undefined;
  } catch {
    return undefined;
  }
}

/** Whether the address that sent this request may go on. */
export async function allowed(name: string, headers: Headers, limiter: RateLimit | undefined = bound(name)): Promise<boolean> {
  const ip = headers.get("cf-connecting-ip");
  if (limiter === undefined || ip === null) return true;
  return (await limiter.limit({ key: ip })).success;
}
