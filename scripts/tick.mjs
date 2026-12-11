// Calls the housekeeping job (/api/cron/tick) once a minute. Runs in the
// "cron" container next to the site. Logs only what changed and errors.
const url = process.env.TICK_URL ?? "http://app:3000/api/cron/tick";
const secret = process.env.CRON_SECRET ?? "";
if (secret.length < 32) {
  console.error("CRON_SECRET is missing");
  process.exit(1);
}

let failures = 0;
async function tick() {
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(50_000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (failures) console.log(`${new Date().toISOString()} housekeeping is working again`);
    failures = 0;
    const { closed = 0, expired = 0, offers = 0, pruned = null } = body;
    if (closed || expired || offers || pruned) console.log(`${new Date().toISOString()} ${JSON.stringify(body)}`);
  } catch (error) {
    failures++;
    if (failures === 1 || failures % 10 === 0) console.error(`${new Date().toISOString()} housekeeping failed (${failures}x): ${error.message}`);
  }
}

process.on("SIGTERM", () => process.exit(0));
for (;;) {
  const started = Date.now();
  await tick();
  await new Promise((resolve) => setTimeout(resolve, Math.max(1000, 60_000 - (Date.now() - started))));
}
