import { describe, expect, it } from "vitest";
import { HttpEngine } from "../src/core/engine.js";
import { EngineArchive } from "../src/core/engineArchive.js";
import { safeSend } from "../src/core/safeSend.js";

const ok = () => Response.json({ state: {}, events: [], legal: [] });
const refused = () => Response.json({ error: "unauthorized", message: "token already used" }, { status: 401 });

/** An engine that gives these answers in turn, and the authorization of each request. */
function answers(...list: (() => Response)[]) {
  const auth: (string | null)[] = [];
  const fetcher = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    auth.push(new Headers(init?.headers).get("authorization"));
    const next = list[auth.length - 1];
    if (next === undefined) throw new Error("one request too many");
    return next();
  }) as typeof fetch;
  let n = 0;
  const sign = async () => ({ authorization: `Bearer ${++n}` });
  return { auth, engine: new HttpEngine("https://e", fetcher, sign), archive: new EngineArchive("https://e", fetcher, sign) };
}

const start = (engine: HttpEngine) => engine.newGame({ players: 2 } as never);

describe("a second try of an engine request", () => {
  it("follows a 401, with a new signature", async () => {
    const t = answers(refused, ok);
    await start(t.engine);
    expect(t.auth).toEqual(["Bearer 1", "Bearer 2"]);
  });

  it("follows an answer that is not JSON and a broken connection", async () => {
    const broken = () => {
      throw new TypeError("network");
    };
    for (const bad of [() => new Response("error code: 520\n", { status: 520 }), () => new Response("\n<html><head>"), broken]) {
      const t = answers(bad, ok);
      await start(t.engine);
      expect(t.auth.length).toBe(2);
    }
  });

  it("is the last one, and the error says why", async () => {
    await expect(start(answers(refused, refused).engine)).rejects.toThrow("engine /new failed with 401: token already used");
    const page = () => new Response("error code: 520\n", { status: 520 });
    await expect(start(answers(page, page).engine)).rejects.toThrow("engine /new answered 520 without JSON: error code: 520");
  });

  it("does not follow an answer of the engine itself", async () => {
    const t = answers(() => Response.json({ message: "broken" }, { status: 503 }));
    await expect(t.archive.put("p", {})).rejects.toThrow("answered 503: broken");
    expect(t.auth.length).toBe(1);
  });

  it("holds for the archive too", async () => {
    const t = answers(refused, ok);
    await t.archive.put("p", {});
    expect(t.auth.length).toBe(2);
  });
});

describe("a message to a page", () => {
  const socket = (readyState: number) => ({
    readyState,
    send: () => {
      throw new TypeError("Can't call WebSocket send() after close().");
    },
  });

  it("is dropped without an error when the page has gone", () => {
    const reports: unknown[] = [];
    for (const state of [2, 3]) safeSend(socket(state), { t: "x" }, (e) => reports.push(e));
    expect(reports).toEqual([]);
  });

  it("is reported, and does not throw, when an open connection fails", () => {
    const reports: unknown[] = [];
    safeSend(socket(1), { t: "x" }, (e) => reports.push(e));
    expect(reports.length).toBe(1);
  });
});
