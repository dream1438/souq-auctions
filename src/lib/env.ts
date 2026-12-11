import "server-only";
import path from "node:path";

const siteUrl = (process.env.SITE_URL ?? process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/$/, "");

/** Server-side configuration, read once from environment variables. */
export const env = {
  /** The site's own database login (souq_app), never the database owner. */
  databaseUrl: process.env.DATABASE_URL ?? "",
  /** Only for a database on another machine: "require" turns on TLS, or give the server's CA certificate (PEM). */
  databaseSsl: process.env.DATABASE_SSL ?? "",
  databaseCaCert: process.env.DATABASE_CA_CERT ?? "",
  idHmacKey: process.env.ID_HMAC_KEY ?? "",
  cronSecret: process.env.CRON_SECRET ?? "",
  whatsappSupportNumber: process.env.WHATSAPP_SUPPORT_NUMBER ?? "",
  /** Public address of the site, used in links the team sends on WhatsApp. No trailing slash. */
  siteUrl,
  /** Where uploaded photos and ID documents are kept. On the server this is a mounted folder that is backed up. */
  storageDir: process.env.STORAGE_DIR || path.join(process.cwd(), ".data", "storage"),
};

/**
 * Sign-in cookies are marked Secure (sent over HTTPS only) whenever the site
 * has an https address, and always in production unless the address is
 * plain http (only for testing a production build on your own computer).
 */
export const secureCookies = () =>
  siteUrl ? siteUrl.startsWith("https://") : process.env.NODE_ENV === "production";

export function requireSecret(name: "idHmacKey" | "cronSecret"): string {
  const value = env[name];
  if (value.length < 32) {
    const variable = name === "idHmacKey" ? "ID_HMAC_KEY" : "CRON_SECRET";
    throw new Error(`${variable} must be set to a random string of at least 32 characters`);
  }
  return value;
}
