import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cookies, headers } from "next/headers";
import { asService, type Db } from "../db";
import { secureCookies } from "../env";
import { hashPassword, needsRehash, verifyPassword } from "./password";
import type { AuthProvider, AuthResult, SessionUser } from "./types";

/**
 * Our own sign-in: email and password, accounts in auth.users, one row in
 * auth.sessions per signed-in browser.
 *
 * - The cookie holds 32 random bytes. The database keeps only their SHA-256,
 *   so stolen database copies or backups cannot be used to sign in.
 * - Sessions last 30 days. Signing out, a password reset, or disabling the
 *   account ends them on the server, not just in the browser.
 * - Failed sign-ins are counted per email and per IP address and slowed down
 *   (see LIMITS), which stops password guessing.
 */
const SESSION_DAYS = 30;
// The per-IP limits are generous on purpose: mobile networks in Egypt put many
// customers behind one shared address. The per-email limit is the real guard.
const LIMITS = {
  failuresPerEmail: { count: 8, minutes: 15 },
  failuresPerIp: { count: 100, minutes: 15 },
  signUpsPerIp: { count: 30, minutes: 60 },
};

const cookieName = () => (secureCookies() ? "__Host-sm_session" : "sm_session");
const tokenHash = (token: string) => createHash("sha256").update(token).digest();

/** The visitor's address as seen by our own reverse proxy (Caddy or Nginx set X-Real-IP). */
async function clientInfo() {
  const list = await headers();
  const ip = (list.get("x-real-ip") ?? "").trim();
  const valid = /^[0-9a-f.:]{3,45}$/i.test(ip) ? ip : null;
  return { ip: valid, userAgent: (list.get("user-agent") ?? "").slice(0, 300) || null };
}

async function startSession(db: Db, user: SessionUser) {
  const token = randomBytes(32).toString("base64url");
  const { ip, userAgent } = await clientInfo();
  await db.query(
    `insert into auth.sessions (user_id, token_hash, expires_at, ip, user_agent)
     values ($1, $2, now() + make_interval(days => $3), $4, $5)`,
    [user.id, tokenHash(token), SESSION_DAYS, ip, userAgent],
  );
  (await cookies()).set(cookieName(), token, {
    httpOnly: true,
    sameSite: "lax",
    secure: secureCookies(),
    path: "/",
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

async function tooMany(db: Db, kind: "sign_in" | "sign_up", email: string | null, ip: string | null): Promise<boolean> {
  if (kind === "sign_up") {
    if (!ip) return false;
    const row = await db.one<{ n: number }>(
      "select count(*)::int as n from auth.attempts where kind = 'sign_up' and ip = $1 and at > now() - make_interval(mins => $2)",
      [ip, LIMITS.signUpsPerIp.minutes],
    );
    return (row?.n ?? 0) >= LIMITS.signUpsPerIp.count;
  }
  const byEmail = await db.one<{ n: number }>(
    "select count(*)::int as n from auth.attempts where not succeeded and lower(email) = lower($1) and at > now() - make_interval(mins => $2)",
    [email, LIMITS.failuresPerEmail.minutes],
  );
  if ((byEmail?.n ?? 0) >= LIMITS.failuresPerEmail.count) return true;
  if (!ip) return false;
  const byIp = await db.one<{ n: number }>(
    "select count(*)::int as n from auth.attempts where kind = 'sign_in' and not succeeded and ip = $1 and at > now() - make_interval(mins => $2)",
    [ip, LIMITS.failuresPerIp.minutes],
  );
  return (byIp?.n ?? 0) >= LIMITS.failuresPerIp.count;
}

const record = (db: Db, kind: "sign_in" | "sign_up", email: string, ip: string | null, succeeded: boolean) =>
  db.query("insert into auth.attempts (kind, email, ip, succeeded) values ($1, $2, $3, $4)", [kind, email, ip, succeeded]);

export const sessionAuth: AuthProvider = {
  async getUser() {
    const token = (await cookies()).get(cookieName())?.value;
    if (!token || token.length > 100) return null;
    return asService(async (db) => {
      const row = await db.one<{ id: string; email: string; session_id: string; stale: boolean }>(
        `select u.id, u.email, s.id as session_id, s.last_seen_at < now() - interval '10 minutes' as stale
         from auth.sessions s join auth.users u on u.id = s.user_id
         where s.token_hash = $1 and s.expires_at > now() and u.disabled_at is null`,
        [tokenHash(token)],
      );
      if (!row) return null;
      if (row.stale) await db.query("update auth.sessions set last_seen_at = now() where id = $1", [row.session_id]);
      return { id: row.id, email: row.email };
    });
  },

  async signUp(email, password): Promise<AuthResult> {
    const { ip } = await clientInfo();
    const encrypted = await hashPassword(password);
    return asService(async (db) => {
      if (await tooMany(db, "sign_up", email, ip)) return { ok: false, code: "too_many_attempts" } as const;
      const id = randomUUID();
      const created = await db.one<{ id: string }>(
        `insert into auth.users (id, email, encrypted_password, last_sign_in_at)
         values ($1, $2, $3, now())
         on conflict ((lower(email))) do nothing
         returning id`,
        [id, email, encrypted],
      );
      await record(db, "sign_up", email, ip, Boolean(created));
      if (!created) return { ok: false, code: "email_taken" } as const;
      const user = { id, email };
      await startSession(db, user);
      return { ok: true, user } as const;
    });
  },

  async signIn(email, password): Promise<AuthResult> {
    const { ip } = await clientInfo();
    const blocked = await asService((db) => tooMany(db, "sign_in", email, ip));
    if (blocked) return { ok: false, code: "too_many_attempts" };

    const row = await asService((db) =>
      db.one<{ id: string; email: string; encrypted_password: string | null; disabled: boolean }>(
        "select id, email, encrypted_password, disabled_at is not null as disabled from auth.users where lower(email) = lower($1)",
        [email],
      ),
    );
    // Always check a password, even for an unknown email, so timing does not reveal which emails exist.
    const good = await verifyPassword(password, row?.encrypted_password);
    const ok = Boolean(row && good && !row.disabled);
    const upgraded = ok && needsRehash(row?.encrypted_password) ? await hashPassword(password) : null;

    return asService(async (db) => {
      await record(db, "sign_in", email, ip, ok);
      if (!ok || !row) return { ok: false, code: "bad_credentials" } as const;
      await db.query(
        "update auth.users set last_sign_in_at = now(), encrypted_password = coalesce($2, encrypted_password) where id = $1",
        [row.id, upgraded],
      );
      const user = { id: row.id, email: row.email };
      await startSession(db, user);
      return { ok: true, user } as const;
    });
  },

  async signOut() {
    const store = await cookies();
    const token = store.get(cookieName())?.value;
    if (token) await asService((db) => db.query("delete from auth.sessions where token_hash = $1", [tokenHash(token)]));
    // Browsers only accept the removal of a __Host- cookie with the same Secure flag and path.
    store.set(cookieName(), "", { httpOnly: true, sameSite: "lax", secure: secureCookies(), path: "/", maxAge: 0 });
  },
};

/** Housekeeping, run by the scheduled job: forget expired sessions and old sign-in attempts. */
export async function pruneAuth(): Promise<{ sessions: number; attempts: number }> {
  return asService(async (db) => {
    const sessions = await db.query("delete from auth.sessions where expires_at < now() returning 1");
    const attempts = await db.query("delete from auth.attempts where at < now() - interval '2 days' returning 1");
    return { sessions: sessions.length, attempts: attempts.length };
  });
}
