// One signed request to the engine service, with one more try after a failure that is not the engine's answer. The engine keeps nothing
// between requests and an archive write replaces the whole file, so a request may be sent twice.
import type { Signer } from "./engineAuth.js";

interface Answer {
  status: number;
  json: unknown;
}

export interface EngineRequest {
  fetcher: typeof fetch;
  baseUrl: string;
  sign: Signer | undefined;
  method: "POST" | "PUT";
  path: string;
  payload: string;
}

async function once(r: EngineRequest): Promise<Answer> {
  const res = await r.fetcher(`${r.baseUrl}${r.path}`, {
    method: r.method,
    headers: { "content-type": "application/json", ...(r.sign ? await r.sign(r.method, r.path, r.payload) : {}) },
    body: r.payload,
  });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    // The page of a proxy in between (Cloudflare, Google), not the engine.
    throw new Error(`engine ${r.path} answered ${res.status} without JSON: ${text.trim().slice(0, 80)}`);
  }
}

/**
 * The answer of the engine. A second try, signed again, follows a 401 (the token lives 30 seconds, and a cold start can take longer), an
 * answer that is not JSON and a connection that broke. Every other answer of the engine is final.
 */
export async function engineRequest(r: EngineRequest): Promise<Answer> {
  try {
    const answer = await once(r);
    if (answer.status !== 401) return answer;
  } catch {
    /* the second try decides */
  }
  return once(r);
}

/** What the engine said about a refusal, for the error report (for example why a signature was refused). */
export function reasonOf(json: unknown): string {
  const message = (json as { message?: unknown } | null)?.message;
  return typeof message === "string" ? `: ${message.slice(0, 200)}` : "";
}
