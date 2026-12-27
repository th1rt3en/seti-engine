// The administrator's page: a passphrase (only its scrypt hash is in the environment) gives a signed cookie that lasts two hours. The page has no link
// anywhere; its address is typed. A few wrong passphrases per address lock it for a quarter of an hour.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { checkPassword } from "./auth";
import { loadConfig } from "./config";
import { type Db, getDb } from "./db";

export const ADMIN_COOKIE = "seti_admin";
export const ADMIN_HOURS = 2;
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60_000;

const sign = (value: string, key: string): string => createHmac("sha256", key).update(value).digest("base64url");

/** The cookie value for an administrator who logs in at `now`: when it expires, and the signature of that. */
export function adminToken(now: number, key = loadConfig().adminPassphraseHash): string {
  const expires = String(now + ADMIN_HOURS * 3_600_000);
  return `${expires}.${sign(expires, key)}`;
}

/** Whether a cookie value was made by `adminToken` with this key and has not expired. */
export function validAdminToken(token: string | undefined, now: number, key = loadConfig().adminPassphraseHash): boolean {
  if (!token || key === "") return false;
  const [expires, signature] = token.split(".");
  if (!expires || !signature) return false;
  const expected = Buffer.from(sign(expires, key));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected) && Number(expires) > now;
}

export async function isAdmin(): Promise<boolean> {
  const token = (await cookies()).get(ADMIN_COOKIE)?.value;
  return validAdminToken(token, Date.now()) && !(await adminTokenRevoked(getDb(), token as string));
}

const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Logout: the cookie stops working, also a copy of it. */
export async function revokeAdminToken(db: Db, token: string, now: number): Promise<void> {
  await db.run("DELETE FROM admin_revoked WHERE expires_at < ?", now);
  await db.run(
    "INSERT OR IGNORE INTO admin_revoked (token_hash, expires_at) VALUES (?, ?)",
    tokenHash(token),
    now + ADMIN_HOURS * 3_600_000,
  );
}

export async function adminTokenRevoked(db: Db, token: string): Promise<boolean> {
  return (await db.all("SELECT 1 AS x FROM admin_revoked WHERE token_hash = ?", tokenHash(token))).length > 0;
}

/** The address that a form of the administrator's page goes back to, with a message: always a page under /admin of this site, whatever the form says. */
export function adminBackUrl(to: string, notice: string, error: boolean): string {
  const home = new URL("https://admin.invalid/admin");
  let url = home;
  try {
    const wanted = new URL(to, home);
    if (wanted.origin === home.origin && /^\/admin(\/|$)/.test(wanted.pathname)) url = wanted;
  } catch {
    // not an address
  }
  url.searchParams.delete("notice");
  url.searchParams.delete("error");
  url.searchParams.set(error ? "error" : "notice", notice);
  return `${url.pathname}${url.search}`;
}

/** True when the passphrase is right. Nothing is said about why it is not. */
export async function checkPassphrase(passphrase: string, hash = loadConfig().adminPassphraseHash): Promise<boolean> {
  return hash !== "" && (await checkPassword(passphrase, hash));
}

/** Too many wrong passphrases lately from this address? */
export async function lockedOut(db: Db, ip: string, now: number): Promise<boolean> {
  const rows = await db.all<{ n: number }>("SELECT COUNT(*) AS n FROM admin_attempts WHERE ip = ? AND at > ?", ip, now - WINDOW_MS);
  return (rows[0]?.n ?? 0) >= MAX_FAILURES;
}

export async function noteFailure(db: Db, ip: string, now: number): Promise<void> {
  await db.run("DELETE FROM admin_attempts WHERE at < ?", now - WINDOW_MS);
  await db.run("INSERT INTO admin_attempts (ip, at) VALUES (?, ?)", ip, now);
}
