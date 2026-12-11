// Account tools for the team, run on the server (there is no email sender yet,
// so a forgotten password is reset by hand and the new one sent on WhatsApp).
//
//   On the server:  ./deploy/souq reset-password person@example.com
//                   ./deploy/souq disable-account person@example.com
//                   ./deploy/souq enable-account person@example.com
//   Locally:        DATABASE_URL=postgres://postgres@127.0.0.1:5432/souq_dev node scripts/account.mjs reset-password person@example.com
//
// reset-password prints a new random password and signs the account out everywhere.
// disable-account stops the account from signing in and ends its sessions.
// DATABASE_URL must be the database owner (postgres).
import { randomBytes, randomInt, scrypt } from "node:crypto";
import pg from "pg";

const [command, email] = process.argv.slice(2);
const commands = ["reset-password", "disable-account", "enable-account"];
if (!commands.includes(command) || !email || !process.env.DATABASE_URL) {
  console.error(`Usage: DATABASE_URL=... node scripts/account.mjs <${commands.join("|")}> <email>`);
  process.exit(1);
}

// Same format as src/lib/auth/password.ts.
const COST = { N: 32768, r: 8, p: 1 };
function hashPassword(password) {
  const salt = randomBytes(16);
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, 64, { ...COST, maxmem: 256 * COST.N * COST.r }, (error, key) =>
      error ? reject(error) : resolve(`scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString("hex")}$${key.toString("hex")}`),
    ),
  );
}

// Easy to read out and type on a phone: no 0/O or 1/l.
function newPassword() {
  const letters = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 12 }, () => letters[randomInt(letters.length)]).join("");
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const user = (await client.query("select id from auth.users where lower(email) = lower($1)", [email])).rows[0];
  if (!user) {
    console.error(`No account with the email ${email}.`);
    process.exitCode = 1;
  } else if (command === "reset-password") {
    const password = newPassword();
    await client.query("begin");
    await client.query("update auth.users set encrypted_password = $2, password_changed_at = now() where id = $1", [
      user.id,
      await hashPassword(password),
    ]);
    await client.query("delete from auth.sessions where user_id = $1", [user.id]);
    await client.query("commit");
    console.log(`New password for ${email}: ${password}\nThe account was signed out everywhere. Ask them to sign in with this password.`);
  } else if (command === "disable-account") {
    await client.query("begin");
    await client.query("update auth.users set disabled_at = coalesce(disabled_at, now()) where id = $1", [user.id]);
    await client.query("delete from auth.sessions where user_id = $1", [user.id]);
    await client.query("commit");
    console.log(`${email} can no longer sign in and was signed out everywhere.`);
  } else {
    await client.query("update auth.users set disabled_at = null where id = $1", [user.id]);
    console.log(`${email} can sign in again.`);
  }
} finally {
  await client.end();
}
