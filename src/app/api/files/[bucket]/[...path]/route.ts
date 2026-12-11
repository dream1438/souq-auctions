import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { asUser } from "@/lib/db";
import { contentTypeFor, isSafePath, readStored } from "@/lib/storage";

/**
 * Serves stored files.
 *   listing-images       public, cached by browsers for a year (names never change)
 *   identity-documents   the owner and the ID review team only, never cached
 */
export async function GET(_request: Request, context: { params: Promise<{ bucket: string; path: string[] }> }) {
  const { bucket, path } = await context.params;
  const filePath = path.join("/");
  if (!isSafePath(filePath)) return new NextResponse("Not found", { status: 404 });

  if (bucket === "listing-images") {
    const bytes = await readStored("listing-images", filePath);
    if (!bytes) return new NextResponse("Not found", { status: 404 });
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "Content-Type": contentTypeFor(filePath),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (bucket === "identity-documents") {
    const user = await auth().getUser();
    if (!user) return new NextResponse("Not found", { status: 404 });
    // Row level security decides: users see their own submission, reviewers and admins see all.
    const allowed = await asUser(user.id, (db) =>
      db.one("select 1 as ok from identity_verifications where $1 in (front_image_path, back_image_path, selfie_image_path) limit 1", [
        filePath,
      ]),
    );
    if (!allowed) return new NextResponse("Not found", { status: 404 });
    const bytes = await readStored("identity-documents", filePath);
    if (!bytes) return new NextResponse("Not found", { status: 404 });
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "Content-Type": contentTypeFor(filePath),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return new NextResponse("Not found", { status: 404 });
}
