-- Platform layer: what the database needs before the app's migrations run.
--
-- The app's migrations (db/migrations) were written in the Supabase style:
-- three database roles decide what a visitor may see, row level security
-- reads the visitor's id from auth.uid(), and accounts live in auth.users.
-- This file provides exactly that on a plain Postgres server, plus the
-- tables our own sign-in needs (sessions and a record of sign-in attempts).
--
-- scripts/migrate.mjs runs it as the database owner before every migration
-- run. Every statement is safe to run again.

-- 1. The three visitor roles. The app's own login role (souq_app) is created
--    by scripts/migrate.mjs and is allowed to switch into these, nothing more.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

-- Nobody but the owner may create objects in public. Each role gets only the
-- table rights the migrations grant (and the defaults below).
revoke create on schema public from public;
grant usage on schema public to anon, authenticated, service_role;

-- Same defaults Supabase applies to new tables, sequences and functions in public.
-- Row level security, column grants and explicit revokes in the migrations narrow these down.
alter default privileges in schema public grant select, insert, update, delete on tables to anon, authenticated, service_role;
alter default privileges in schema public grant usage, select on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

-- 2. Accounts and sign-in.
create schema if not exists auth;
revoke all on schema auth from public;
grant usage on schema auth to anon, authenticated, service_role;

create table if not exists auth.users (
  id uuid primary key,
  email text not null,
  -- "scrypt$N$r$p$salt$hash", see src/lib/auth/password.ts
  encrypted_password text,
  created_at timestamptz not null default now(),
  last_sign_in_at timestamptz,
  password_changed_at timestamptz,
  -- Set by staff to stop an account from signing in at all.
  disabled_at timestamptz
);
-- Columns added after the first version of this file.
alter table auth.users add column if not exists created_at timestamptz not null default now();
alter table auth.users add column if not exists last_sign_in_at timestamptz;
alter table auth.users add column if not exists password_changed_at timestamptz;
alter table auth.users add column if not exists disabled_at timestamptz;
create unique index if not exists users_email_key_ci on auth.users (lower(email));

-- One row per signed-in browser. The cookie holds a random token; only its
-- SHA-256 is stored, so a copy of the database cannot be used to sign in.
create table if not exists auth.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  token_hash bytea not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now(),
  ip inet,
  user_agent text
);
create index if not exists sessions_user_idx on auth.sessions (user_id);
create index if not exists sessions_expires_idx on auth.sessions (expires_at);

-- Sign-in and sign-up attempts, for slowing down password guessing. Pruned daily.
create table if not exists auth.attempts (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('sign_in', 'sign_up')),
  email text,
  ip inet,
  succeeded boolean not null,
  at timestamptz not null default now()
);
create index if not exists attempts_email_idx on auth.attempts (lower(email), at) where not succeeded;
create index if not exists attempts_ip_idx on auth.attempts (ip, kind, at);
create index if not exists attempts_at_idx on auth.attempts (at);

-- Only trusted server code (as service_role, after its own checks) touches these tables.
revoke all on all tables in schema auth from anon, authenticated;
grant select, insert, update, delete on auth.users, auth.sessions, auth.attempts to service_role;

-- The id of the visitor the current transaction acts for (set by src/lib/db.ts), or null.
create or replace function auth.uid() returns uuid
language sql stable
as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

grant execute on function auth.uid() to anon, authenticated, service_role;
