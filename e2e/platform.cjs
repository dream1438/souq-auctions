// End-to-end check of the self-hosted platform pieces: our own sign-in sessions,
// password guessing limits, the account tools, live bid updates and the health check.
// Run it after e2e/market.cjs (it needs one live auction in the database).
//   E2E_BASE_URL       default http://localhost:3000
//   E2E_DATABASE_URL   the database OWNER, default postgres://postgres@127.0.0.1:5432/souq_dev
//   E2E_CHROMIUM_ARGS  optional, e.g. "--ignore-certificate-errors" to test through a local HTTPS proxy
// Only ever point this at a throwaway local database: it creates accounts and changes rows directly.
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/souq_dev";
const ROOT = path.join(__dirname, "..");
const run = Date.now().toString(36);
const sql = (text) => execFileSync("psql", [DATABASE_URL, "-X", "-q", "-A", "-t", "-c", text]).toString().trim();
const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
};
const account = (...args) =>
  execFileSync("node", ["scripts/account.mjs", ...args], { cwd: ROOT, env: { ...process.env, DATABASE_URL } }).toString();

async function signIn(page, email, password) {
  await page.goto(`${BASE}/en/sign-in`);
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click('main button[type="submit"]');
  await Promise.race([
    page.waitForURL("**/account", { timeout: 15000 }),
    page.waitForSelector('main p[role="alert"]', { timeout: 15000 }),
  ]).catch(() => undefined);
  const alert = await page.locator('main p[role="alert"]').first().textContent({ timeout: 500 }).catch(() => "");
  return { ok: page.url().endsWith("/account"), alert: alert ?? "" };
}

(async () => {
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => ({}));
  check("health check reports the database is reachable", health.ok === true);

  const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
  try {
    const email = `platform-${run}@example.test`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${BASE}/en/sign-up`);
    await page.fill("#email", email);
    await page.fill("#password", "correct horse battery");
    await page.fill("#display_name", "Platform Check");
    await page.fill("#phone", "0101234" + String(Math.floor(1000 + Math.random() * 8999)));
    await page.check('input[name="terms"]');
    await page.click('main button[type="submit"]');
    await page.waitForURL("**/account/verify", { timeout: 15000 });

    const userId = sql(`select id from auth.users where email='${email}'`);
    check("password is stored as a strong scrypt hash", /^scrypt\$32768\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(sql(`select encrypted_password from auth.users where id='${userId}'`)));
    check("one session row after sign-up", sql(`select count(*) from auth.sessions where user_id='${userId}'`) === "1");
    check("session stores a hash, not the token", sql(`select length(token_hash) from auth.sessions where user_id='${userId}'`) === "32");
    const cookie = (await context.cookies()).find((c) => c.name.endsWith("sm_session"));
    check("session cookie is HttpOnly and SameSite=Lax", Boolean(cookie && cookie.httpOnly && cookie.sameSite === "Lax"));
    check("the database never holds the cookie value", sql(`select count(*) from auth.sessions where encode(token_hash,'escape') like '%${cookie.value.slice(0, 10)}%'`) === "0");

    // A stolen cookie stops working once the session is gone.
    await page.locator('header button[type="submit"]').first().click();
    await page.waitForLoadState("networkidle");
    check("sign-out deletes the session on the server", sql(`select count(*) from auth.sessions where user_id='${userId}'`) === "0");
    const thief = await browser.newContext();
    await thief.addCookies([{ ...cookie }]);
    const thiefPage = await thief.newPage();
    await thiefPage.goto(`${BASE}/en/account`);
    // The page streams, so the redirect to sign-in can arrive just after the first response.
    const redirected = await thiefPage.waitForURL("**/sign-in**", { timeout: 10000 }).then(() => true, () => false);
    check("an old cookie no longer signs anyone in", redirected, thiefPage.url());
    await thief.close();

    // Password guessing is slowed down per email.
    const guesser = await (await browser.newContext()).newPage();
    for (let i = 0; i < 8; i++) await signIn(guesser, email, `wrong-${i}`);
    const blocked = await signIn(guesser, email, "correct horse battery");
    check("after 8 wrong passwords even the right one is refused for a while", !blocked.ok && blocked.alert.includes("Too many attempts"), blocked.alert);
    sql(`delete from auth.attempts where lower(email)=lower('${email}')`);
    const allowed = await signIn(guesser, email, "correct horse battery");
    check("sign-in works again once the window has passed", allowed.ok, allowed.alert);
    check("last sign-in time is recorded", sql(`select last_sign_in_at is not null from auth.users where id='${userId}'`) === "t");

    // Team tools: reset a forgotten password, disable an account.
    const output = account("reset-password", email);
    const newPassword = (output.match(/: (\S{12})\n/) ?? [])[1];
    check("reset-password prints a new 12-character password", Boolean(newPassword));
    check("reset-password signs the account out everywhere", sql(`select count(*) from auth.sessions where user_id='${userId}'`) === "0");
    sql(`delete from auth.attempts where lower(email)=lower('${email}')`);
    check("the old password stops working", !(await signIn(await (await browser.newContext()).newPage(), email, "correct horse battery")).ok);
    check("the new password works", (await signIn(await (await browser.newContext()).newPage(), email, newPassword)).ok);
    account("disable-account", email);
    check("a disabled account cannot sign in", !(await signIn(await (await browser.newContext()).newPage(), email, newPassword)).ok);
    account("enable-account", email);
    sql(`delete from auth.attempts where lower(email)=lower('${email}')`);
    check("an enabled account can sign in again", (await signIn(await (await browser.newContext()).newPage(), email, newPassword)).ok);

    // Live bid updates.
    const listingId = sql("select id from listings where status='active' and format='auction' and ends_at > now() + interval '10 minutes' order by created_at desc limit 1");
    if (!listingId) {
      check("an active auction exists for the live update check (run e2e/market.cjs first)", false);
    } else {
      check("live stream refuses a bad listing id", (await fetch(`${BASE}/api/live/listings/not-a-uuid`)).status === 404);
      const controller = new AbortController();
      const response = await fetch(`${BASE}/api/live/listings/${listingId}`, { signal: controller.signal });
      check("live stream opens as text/event-stream", (response.headers.get("content-type") ?? "").startsWith("text/event-stream"));
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let received = "";
      const waitFor = (needle, ms) =>
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), ms);
          (async () => {
            while (!received.includes(needle)) {
              const { value, done } = await reader.read().catch(() => ({ done: true }));
              if (done) break;
              received += decoder.decode(value);
            }
            clearTimeout(timer);
            resolve(received.includes(needle));
          })();
        });
      await waitFor(": connected", 5000);
      sql(`update listings set description = description || ' ' where id='${listingId}'`);
      check("a change to the listing is pushed within 3 seconds", await waitFor("event: change", 3000));
      controller.abort();

      // The page itself updates without the visitor reloading.
      const watcher = await (await browser.newContext()).newPage();
      await watcher.goto(`${BASE}/en/listings/${listingId}`);
      await watcher.waitForSelector('main:not([aria-busy="true"])');
      await watcher.waitForTimeout(1500);
      const before = sql(`select current_price from listings where id='${listingId}'`);
      const bumped = Number(before) + 777700; // EGP 7,777 more, easy to spot
      sql(`update listings set current_price = ${bumped} where id='${listingId}'`);
      const formatted = (bumped / 100).toLocaleString("en-US");
      const shown = await watcher
        .waitForFunction((needle) => (document.querySelector("main")?.textContent ?? "").includes(needle), formatted, { timeout: 5000 })
        .then(() => true, () => false);
      check("an open listing page shows the new price within 5 seconds, without a reload", shown, formatted);
      sql(`update listings set current_price = ${before} where id='${listingId}'`);
    }
  } finally {
    await browser.close();
  }
  const passed = results.filter(Boolean).length;
  console.log(`${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
