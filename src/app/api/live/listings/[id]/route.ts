import { isUuid } from "@/lib/db";
import { liveWatcherCount, watchListing } from "@/lib/live";

/**
 * Server-Sent Events stream for one listing. Sends "change" when a bid or
 * the auction state changes; the page then refreshes itself. Carries no
 * data, so it is safe to serve to anyone.
 */
const MAX_WATCHERS = 5000;

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  if (!isUuid(id)) return new Response("Not found", { status: 404 });
  // Past this many open streams, browsers fall back to refreshing on a timer.
  if (liveWatcherCount() >= MAX_WATCHERS) return new Response("Busy", { status: 503 });

  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      // Tell the browser to wait 5 seconds before reconnecting, and confirm the stream is open.
      send("retry: 5000\n: connected\n\n");
      let pending: ReturnType<typeof setTimeout> | null = null;
      const unwatch = watchListing(id.toLowerCase(), () => {
        // Several bids in the same moment become one refresh.
        pending ??= setTimeout(() => {
          pending = null;
          send("event: change\ndata: {}\n\n");
        }, 250);
      });
      // A comment every 25 seconds keeps proxies from closing a quiet connection.
      const heartbeat = setInterval(() => send(": ping\n\n"), 25_000);
      stop = () => {
        clearInterval(heartbeat);
        if (pending) clearTimeout(pending);
        unwatch();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      request.signal.addEventListener("abort", () => stop());
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
