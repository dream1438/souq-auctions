# Put Souq Mania online on your Hostinger VPS

Everything runs on your own server: the database, sign-in, photo storage, live bids, the scheduler and the backups. No Supabase, no Vercel, no other accounts.

Your part takes about 20 minutes and is five steps. The setup script does the rest.

**Your server**: Hostinger KVM 4 (`srv2210709.hstgr.cloud`, IP `189.105.37.236`), Ubuntu 26.04. It already runs your **amanfold** project. The setup adds Souq Mania next to it in its own folder (`/opt/souqmania`) and its own Docker project (`souqmania`). It does not stop, change or reuse anything that amanfold uses.

## 1. Merge the code

On GitHub, merge the three pull requests in order: #1 (site skeleton), #2 (launch features), then the VPS pull request.

## 2. Point the domain at the server

Register `souqmania.com` if you have not yet. Tip: your VPS plan came with a free domain that is still unclaimed in hPanel (**Domains**), so it may cost nothing.

In the domain's DNS settings, add two records:

| Type | Name | Points to |
| --- | --- | --- |
| A | `@` | `189.105.37.236` |
| A | `www` | `189.105.37.236` |

If the domain is at Hostinger: hPanel > **Domains** > souqmania.com > **DNS / Nameservers**. Changes usually work within an hour.

## 3. Run the setup

Open the server's terminal: hPanel > **VPS** > **Browser terminal** (or `ssh root@189.105.37.236` from your computer). Paste these two lines:

```bash
git clone https://github.com/dream1438/souq-auctions.git /opt/souqmania
cd /opt/souqmania && ./deploy/install.sh souqmania.com
```

It takes about 5 minutes the first time. It:

- creates new random passwords and keys in `/opt/souqmania/deploy/.env`
- builds the site and starts the database, the site, the every-minute scheduler and the nightly backups
- sets up HTTPS. It checks what already uses the web ports (80/443) on the server: if nothing does, it starts its own web server with automatic certificates; if Nginx or Caddy is already there (for amanfold), it adds Souq Mania to it next to the existing sites. It prints what it chose.
- ends with **Done** and your next steps

If the domain did not point at the server yet, the site still starts. Run the same two lines again once DNS works; nothing is replaced.

## 4. Save the keys

Run this and copy everything it shows into your password manager:

```bash
cat /opt/souqmania/deploy/.env
```

The most important line is `ID_HMAC_KEY`. If it is ever lost or changed, the "one ID, one account" check stops recognising members who verified before. Never paste this file into a chat or email.

## 5. Make yourself admin

1. Open `https://souqmania.com` and sign up with the email you will use as admin.
2. In the server terminal:

```bash
/opt/souqmania/deploy/souq make-admin you@example.com
```

3. Reload the site. An **Admin** link appears. Team members get roles the same way: add `moderator`, `kyc_reviewer`, `finance` or `support` after the email.

## Check it before telling anyone

Do one full round with two test accounts: sign up, submit an ID, approve it as admin, list an item with photos, bid from the second account (the first account's open listing page updates by itself within a second), buy a fixed-price item, mark it shipped, then delivered in the admin.

---

## Everyday commands

All from the server terminal. `/opt/souqmania/deploy/souq help` lists them.

| To | Run |
| --- | --- |
| See if everything is up, and the last backup | `/opt/souqmania/deploy/souq status` |
| Put new code live after merging a pull request | `/opt/souqmania/deploy/souq update` |
| A member forgot their password | `/opt/souqmania/deploy/souq reset-password their@email.com` (prints a new one to send them on WhatsApp) |
| Block an account from signing in | `/opt/souqmania/deploy/souq disable-account their@email.com` |
| See what the site is doing | `/opt/souqmania/deploy/souq logs app` |
| Back up right now | `/opt/souqmania/deploy/souq backup-now` |

`update` downloads the latest code, rebuilds, and applies any new database changes by itself. The site is down for a few seconds while it restarts.

## Backups

Every night at 3:00 (Cairo time) the server saves the whole database and every uploaded photo and ID document to `/opt/souqmania/deploy/data/backups`, one folder per night, kept for 14 days. `souq status` shows the last one.

To put a backup back: `souq backups` lists them, then `souq restore 2026-12-20_0300`. It checks the files, asks you to type RESTORE, makes a safety backup of the current state first, and keeps the replaced database and files until you delete them.

Hostinger also keeps weekly snapshots of the whole server (hPanel > VPS > **Backups**), which covers a lost server, but a week is a lot of lost orders.

### Off-site backups (recommended within the first month)

The nightly backups live on the same server. To also copy each one to a cloud drive (Google Drive, Dropbox, Backblaze, and others):

1. Run `/opt/souqmania/deploy/souq offsite-setup` and answer the questions. Create the cloud drive first (say, named `drive`), then add a second remote of type **crypt** named `offsite` that points at `drive:souqmania-backups`. The crypt layer encrypts everything before it leaves the server, which matters because backups contain ID photos.
2. In `/opt/souqmania/deploy/.env`, set `OFFSITE_REMOTE=offsite:` and run `/opt/souqmania/deploy/souq start`.
3. The next night's backup is copied there too. `souq logs backup` shows it.

## What runs where

| Part | Replaces | Where |
| --- | --- | --- |
| Postgres 17 database | Supabase database | Docker container `souqmania-db-1`, not reachable from the internet |
| Sign-in (email and password) | Supabase Auth | Inside the site. Passwords are hashed with scrypt, sessions live in the database and end on sign-out or password reset, repeated wrong passwords are slowed down. |
| Photos and ID documents | Supabase Storage | `/opt/souqmania/deploy/data/storage`. ID photos are only served to their owner and the ID reviewers. |
| Live bid updates | Supabase Realtime | Postgres notifications pushed to open listing pages (Server-Sent Events) |
| Scheduler, every minute | Supabase pg_cron | Docker container `souqmania-cron-1` |
| Backups | Supabase backups | Docker container `souqmania-backup-1` |
| HTTPS | Vercel | Caddy (own or existing) or your existing Nginx with certbot |

## Not done yet

- **Emails.** The site sends no email, so there is no "confirm your email" or "forgot password" link. Password resets go through the team (`souq reset-password`). Adding an email sender (for example Resend) is a small follow-up.
- **Monitoring.** Add a free uptime monitor (for example UptimeRobot) on `https://souqmania.com/api/health`, so you hear about an outage before customers do.
