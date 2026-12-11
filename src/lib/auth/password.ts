import "server-only";
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * Password hashing with scrypt (built into Node, no extra package).
 * Stored as "scrypt$N$r$p$salt$hash" so the cost can be raised later without
 * breaking older passwords: needsRehash() tells sign-in to upgrade them.
 */
const COST = { N: 32768, r: 8, p: 1 };
const KEY_LENGTH = 64;

function derive(password: string, salt: Buffer, options: { N: number; r: number; p: number }): Promise<Buffer> {
  const settings: ScryptOptions = { ...options, maxmem: 256 * options.N * options.r };
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, settings, (error, key) => (error ? reject(error) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString("hex")}$${key.toString("hex")}`;
}

function parse(stored: string | null | undefined) {
  const parts = (stored ?? "").split("$");
  if (parts[0] !== "scrypt" || parts.length !== 6) return null;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 1 << 20) return null;
  return { N, r, p, salt: Buffer.from(parts[4], "hex"), key: Buffer.from(parts[5], "hex") };
}

// Used when the email is unknown, so a wrong email takes as long as a wrong password.
let decoy: Promise<string> | null = null;

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parsed = parse(stored);
  if (!parsed) {
    decoy ??= hashPassword(randomBytes(16).toString("hex"));
    const fake = parse(await decoy)!;
    await derive(password, fake.salt, fake);
    return false;
  }
  const actual = await derive(password, parsed.salt, parsed);
  return actual.length === parsed.key.length && timingSafeEqual(actual, parsed.key);
}

export function needsRehash(stored: string | null | undefined): boolean {
  const parsed = parse(stored);
  return !parsed || parsed.N < COST.N || parsed.r !== COST.r || parsed.p !== COST.p;
}
