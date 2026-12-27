import { readFileSync } from "node:fs";
import { ADMIN_HOURS, adminBackUrl, adminToken, adminTokenRevoked, revokeAdminToken } from "@/lib/admin";
import { deleteAccount } from "@/lib/adminData";
import { issueRecoveryCode, limitedLogin, signup } from "@/lib/auth";
import { dropConnections } from "@/lib/connections";
import { SqliteDb, migrationSql } from "@/lib/db";
import { soloCount } from "@/lib/queries";
import { allowed } from "@/lib/rateLimit";
import { saveSettings } from "@/lib/userSettings";
import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

const memory = () => new SqliteDb(":memory:", migrationSql());
const WRONG = "The username or the password is wrong.";
const TOO_MANY = "Too many tries";

describe("the limit on wrong passwords", () => {
  it("stops an address after ten wrong tries, also when they are sent at the same time, and lets it go on after a quarter of an hour", async () => {
    const db = memory();
    await signup(db, "Ann", "password1");
    const burst = await Promise.allSettled(Array.from({ length: 14 }, (_, i) => limitedLogin(db, "3.3.3.3", `nobody${i}`, "x", 1000)));
    const looked = burst.filter((t) => t.status === "rejected" && String(t.reason.message) === WRONG);
    expect(looked.length).toBeLessThanOrEqual(10); // the others were refused before the password was looked at
    for (let i = 0; i < 10; i++) await expect(limitedLogin(db, "1.1.1.1", `nobody${i}`, "x", 1000)).rejects.toThrow(WRONG);
    await expect(limitedLogin(db, "1.1.1.1", "Ann", "password1", 2000)).rejects.toThrow(TOO_MANY); // the right password too
    expect((await limitedLogin(db, "2.2.2.2", "Ann", "password1", 2000)).name).toBe("Ann"); // another address
    expect((await limitedLogin(db, "1.1.1.1", "Ann", "password1", 2000 + 15 * 60_000)).name).toBe("Ann");
  });

  it("stops the guessing of one account from many addresses", async () => {
    const db = memory();
    await signup(db, "Ann", "password1");
    for (let i = 0; i < 20; i++) await expect(limitedLogin(db, `10.0.0.${i}`, i % 2 ? "ann" : " ANN", "x", 1000)).rejects.toThrow(WRONG);
    await expect(limitedLogin(db, "10.0.1.1", "Ann", "x", 1000)).rejects.toThrow(TOO_MANY);
  });

  it("does not count a login that succeeds", async () => {
    const db = memory();
    await signup(db, "Ann", "password1");
    for (let i = 0; i < 30; i++) await limitedLogin(db, "1.1.1.1", "Ann", "password1", 1000 + i);
    expect(await db.all("SELECT * FROM auth_attempts")).toEqual([]);
  });
});

describe("the administrator's page", () => {
  it("goes back only to a page under /admin of this site", () => {
    expect(adminBackUrl("/admin?tab=2&notice=old", "Done", false)).toBe("/admin?tab=2&notice=Done");
    for (const to of [
      "/admin/..//evil.example/x",
      "//evil.example/admin",
      "https://evil.example/admin",
      "/administrator",
      "/admin/../lobby",
      "http://[",
      "",
    ])
      expect(adminBackUrl(to, "No", true)).toBe("/admin?error=No");
  });

  it("a cookie that was logged out stays invalid, and another one does not", async () => {
    const db = memory();
    const t = adminToken(1000, "key");
    expect(await adminTokenRevoked(db, t)).toBe(false);
    await revokeAdminToken(db, t, 2000);
    expect(await adminTokenRevoked(db, t)).toBe(true);
    expect(await adminTokenRevoked(db, adminToken(3000, "key"))).toBe(false);
    await revokeAdminToken(db, "other", 2000 + ADMIN_HOURS * 3_600_000 + 1); // the entries of cookies that have expired go
    expect(await db.all("SELECT * FROM admin_revoked")).toHaveLength(1);
  });

  it("deletes an account with its recovery code and its settings", async () => {
    const db = memory();
    const ann = await signup(db, "Ann", "password1");
    await issueRecoveryCode(db, ann.id);
    await saveSettings(db, ann.id, {});
    expect(await deleteAccount(db, ann.id)).toBe(true);
    for (const table of ["users", "recovery_codes", "user_settings"]) expect(await db.all(`SELECT * FROM ${table}`)).toEqual([]);
  });
});

describe("the solo leaderboard", () => {
  it("leaves out a game whose seed the player chose", async () => {
    const db = memory();
    for (const id of ["free", "chosen"]) {
      await db.run(
        `INSERT INTO games (id, status, reason, options_json, clock_json, rated, created_at) VALUES (?, 'finished', 'completed', '{"players":1}', '{}', 0, 1)`,
        id,
      );
      await db.run("INSERT INTO game_players (game_id, seat, user_id, name, registered, score) VALUES (?, 0, 'u', 'Ann', 1, 200)", id);
    }
    await db.run("INSERT INTO seeded_games (game_id) VALUES ('chosen')");
    expect(await soloCount(db, { difficulty: null, expansion: null })).toBe(1);
  });
});

describe("the end of a session", () => {
  it("closes the connections to the player's open games, and a Worker that fails does not matter", async () => {
    const db = memory();
    for (const [id, status, user] of [
      ["a", "playing", "u"],
      ["b", "lobby", "u"],
      ["c", "finished", "u"],
      ["d", "playing", "v"],
    ]) {
      await db.run(
        "INSERT INTO games (id, status, options_json, clock_json, rated, created_at) VALUES (?, ?, '{}', '{}', 0, 1)",
        id,
        status,
      );
      await db.run("INSERT INTO game_players (game_id, seat, user_id, name, registered) VALUES (?, 0, ?, 'x', 1)", id, user);
    }
    const closed: string[] = [];
    await dropConnections(db, { id: "u", name: "x", isGuest: false }, async (_, id) => {
      closed.push(id);
      throw new Error("down");
    });
    expect(closed.sort()).toEqual(["a", "b"]);
  });
});

describe("limits and headers", () => {
  it("asks the limit of Cloudflare for the address, and has none outside Cloudflare", async () => {
    const h = new Headers({ "cf-connecting-ip": "1.1.1.1" });
    const no = { limit: async ({ key }: { key: string }) => ({ success: key !== "1.1.1.1" }) };
    expect(await allowed("X", h, no)).toBe(false);
    expect(await allowed("X", new Headers({ "cf-connecting-ip": "2.2.2.2" }), no)).toBe(true);
    expect(await allowed("X", h)).toBe(true);
  });

  it("enforces a content security policy that lets the page reach the game Worker of wrangler.toml", async () => {
    const all = (await nextConfig.headers?.())?.[0]?.headers ?? [];
    const policy = all.find((x) => x.key === "Content-Security-Policy")?.value ?? "";
    const ws = /^WORKER_WS_URL = "([^"]+)"/m.exec(readFileSync("wrangler.toml", "utf8"))?.[1];
    expect(ws).toMatch(/^wss:/);
    expect(policy.split("; ").find((p) => p.startsWith("connect-src"))).toContain(ws);
  });
});
