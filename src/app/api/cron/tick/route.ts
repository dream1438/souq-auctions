import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { pruneAuth } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { runJobs } from "@/lib/market";

/**
 * Scheduled housekeeping: closes ended auctions, cancels unconfirmed wins and
 * moves items on to the backup winner. Once an hour it also forgets expired
 * sign-in sessions. On the server the "cron" container calls it every minute with
 *   Authorization: Bearer <CRON_SECRET>
 * Pages also settle the listing or order being viewed, so nothing depends on this alone.
 */
export async function GET(request: Request) {
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${env.cronSecret}`);
  if (!env.cronSecret || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const report = await runJobs();
  const pruned = new Date().getUTCMinutes() === 7 ? await pruneAuth() : null;
  return NextResponse.json({ ...report, pruned });
}
