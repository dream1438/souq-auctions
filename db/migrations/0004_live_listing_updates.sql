-- Live bid updates.
--
-- Whenever a listing changes (a new bid, a new price, the end time pushed
-- out, the auction closing), Postgres sends a notification on the channel
-- "listing_changed" with the listing id. The app listens on that channel and
-- tells every browser that has the listing open to refresh it
-- (src/lib/live.ts and /api/live/listings/[id]). Only the id is sent, never
-- prices or bidders: each browser re-reads the page with its own access rights.
--
-- Notifications are delivered when the transaction commits, and only once per
-- listing per transaction, so a bid that touches the row several times sends one.

create or replace function notify_listing_changed() returns trigger
language plpgsql
as $$
begin
  perform pg_notify('listing_changed', new.id::text);
  return null;
end;
$$;

revoke execute on function notify_listing_changed() from public, anon, authenticated, service_role;

drop trigger if exists listings_notify_changed on listings;
create trigger listings_notify_changed
  after update on listings
  for each row
  when (old.* is distinct from new.*)
  execute function notify_listing_changed();
