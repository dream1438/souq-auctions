import "server-only";
import { Client } from "pg";
import { env } from "./env";

/**
 * Live listing updates. One database connection per app process listens on
 * the "listing_changed" channel (see db/migrations/0004) and passes each
 * listing id to the browsers watching that listing. Browsers then re-read
 * the page themselves, with their own access rights.
 *
 * If the connection drops, it reconnects with a growing delay and tells every
 * watcher to refresh once, in case something changed while it was away.
 */
type Watcher = () => void;

const state = globalThis as unknown as {
  souqLive?: { watchers: Map<string, Set<Watcher>>; client: Client | null; connecting: boolean; delay: number };
};
const live = (state.souqLive ??= { watchers: new Map(), client: null, connecting: false, delay: 1000 });

function notifyAll() {
  for (const set of live.watchers.values()) for (const watcher of set) watcher();
}

async function connect() {
  if (live.client || live.connecting || !env.databaseUrl) return;
  live.connecting = true;
  const client = new Client({ connectionString: env.databaseUrl, keepAlive: true });
  const retry = () => {
    if (live.client === client) live.client = null;
    client.removeAllListeners();
    client.end().catch(() => undefined);
    const wait = live.delay;
    live.delay = Math.min(live.delay * 2, 30_000);
    setTimeout(() => {
      if (live.watchers.size) void connect();
    }, wait);
  };
  try {
    client.on("notification", (message) => {
      const set = message.payload ? live.watchers.get(message.payload) : undefined;
      if (set) for (const watcher of set) watcher();
    });
    client.on("error", (error) => {
      console.error("[live] connection lost", error.message);
      retry();
    });
    await client.connect();
    await client.query("listen listing_changed");
    const reconnected = live.delay > 1000;
    live.client = client;
    live.delay = 1000;
    if (reconnected) notifyAll();
  } catch (error) {
    console.error("[live] cannot listen", (error as Error).message);
    retry();
  } finally {
    live.connecting = false;
  }
}

/** Calls `onChange` whenever the listing changes. Returns the function that stops watching. */
export function watchListing(listingId: string, onChange: Watcher): () => void {
  let set = live.watchers.get(listingId);
  if (!set) live.watchers.set(listingId, (set = new Set<Watcher>()));
  set.add(onChange);
  void connect();
  return () => {
    set.delete(onChange);
    if (!set.size) live.watchers.delete(listingId);
  };
}

export const liveWatcherCount = () => [...live.watchers.values()].reduce((sum, set) => sum + set.size, 0);
