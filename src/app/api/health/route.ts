import { NextResponse } from "next/server";
import { asAnon } from "@/lib/db";

/** For the container health check and uptime monitors: is the site up and can it reach the database? */
export async function GET() {
  try {
    await asAnon((db) => db.one("select 1 as ok"));
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ ok: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
