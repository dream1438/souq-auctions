#!/usr/bin/env bash
# One-time setup of Souq Mania on an Ubuntu server (Hostinger VPS). Safe to run
# again: it never replaces existing secrets or data, and it does not touch
# other sites or Docker projects already on the server.
#
#   sudo ./deploy/install.sh souqmania.com
#
# What it does:
#   1. installs Docker if it is missing
#   2. creates deploy/.env with new random passwords and keys (only the first time)
#   3. builds and starts the database, the site, the scheduler and the backups
#   4. puts HTTPS in front of the site:
#        - ports 80/443 free         -> starts its own Caddy web server (automatic certificates)
#        - Nginx already on 80/443   -> adds a site to Nginx and gets a certificate with certbot
#        - Caddy already on 80/443   -> adds a site block to /etc/caddy/Caddyfile
#        - anything else             -> prints what to point at the site
#      Force a choice with PROXY=caddy|nginx|host-caddy|none.
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DEPLOY_DIR"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "Run this as root: sudo ./deploy/install.sh yourdomain.com"

DOMAIN="${1:-}"
if [ -z "$DOMAIN" ] && [ -f .env ]; then DOMAIN="$(grep -E '^SITE_DOMAIN=' .env | cut -d= -f2-)"; fi
if [ -z "$DOMAIN" ]; then read -r -p "Domain for the site (for example souqmania.com): " DOMAIN; fi
DOMAIN="$(echo "$DOMAIN" | tr 'A-Z' 'a-z' | sed -E 's#^https?://##; s#/.*$##; s#^www\.##')"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || fail "'$DOMAIN' does not look like a domain name."

# 1. Docker -----------------------------------------------------------------------
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true

# 2. Secrets (only created once, never overwritten) ---------------------------------
port_in_use() { ss -ltnH "( sport = :$1 )" 2>/dev/null | grep -q .; }
secret() { openssl rand -hex 32; }
set_env() { # set_env NAME VALUE: add or replace one line in .env
  if grep -qE "^$1=" .env; then sed -i "s#^$1=.*#$1=$2#" .env; else echo "$1=$2" >> .env; fi
}

if [ ! -f .env ]; then
  say "Creating deploy/.env with new passwords and keys"
  APP_PORT=3100
  while port_in_use "$APP_PORT"; do APP_PORT=$((APP_PORT + 1)); done
  umask 077
  cat > .env <<ENV
# Souq Mania server settings. Created by deploy/install.sh on $(date -u +%Y-%m-%d).
# Keep a copy of this file somewhere safe (a password manager), especially ID_HMAC_KEY:
# if it is ever lost or changed, the "one ID, one account" check stops recognising
# members who verified before. Never commit this file or paste it into a chat.
SITE_DOMAIN=$DOMAIN
SITE_URL=https://$DOMAIN
POSTGRES_PASSWORD=$(secret)
APP_DB_PASSWORD=$(secret)
ID_HMAC_KEY=$(secret)
CRON_SECRET=$(secret)
APP_PORT=$APP_PORT
# Optional: support WhatsApp number, digits only with country code, e.g. 201012345678
WHATSAPP_SUPPORT_NUMBER=
# Backups: hour of the night (Cairo time) and how many days to keep them.
BACKUP_HOUR=03
BACKUP_KEEP_DAYS=14
# Optional off-site copy of every backup, e.g. OFFSITE_REMOTE=offsite:souqmania (see docs/go-live-vps.md)
OFFSITE_REMOTE=
COMPOSE_PROFILES=
ENV
  umask 022
else
  say "Keeping the existing deploy/.env (passwords and keys unchanged)"
  set_env SITE_DOMAIN "$DOMAIN"
  set_env SITE_URL "https://$DOMAIN"
fi
chmod 600 .env
set -a; . ./.env; set +a

# 3. Where HTTPS comes from -----------------------------------------------------------
web_owner() { ss -ltnpH "( sport = :80 or sport = :443 )" 2>/dev/null | grep -oE 'users:\(\("[^"]+' | head -1 | sed 's/users:(("//'; }
OWNER="$(web_owner || true)"
if [ -z "${PROXY:-}" ]; then
  if [ "${COMPOSE_PROFILES:-}" = "caddy" ]; then PROXY=caddy            # chosen on an earlier run
  elif [ -z "$OWNER" ]; then PROXY=caddy
  elif [ "$OWNER" = "nginx" ]; then PROXY=nginx
  elif [ "$OWNER" = "caddy" ] && [ -f /etc/caddy/Caddyfile ]; then PROXY=host-caddy
  else PROXY=none
  fi
fi
if [ "$PROXY" = caddy ]; then set_env COMPOSE_PROFILES caddy; else set_env COMPOSE_PROFILES ""; fi
set -a; . ./.env; set +a

# 4. Start ------------------------------------------------------------------------------
say "Preparing folders"
mkdir -p data/storage data/backups data/rclone
chown -R 1000:1000 data/storage
chmod 700 data/backups data/rclone

dc() { docker compose --env-file .env -f compose.yaml "$@"; }
say "Building the site (takes a few minutes the first time)"
[ "${SKIP_BUILD:-}" = 1 ] || dc build app backup
say "Starting database, site, scheduler and backups"
dc up -d --remove-orphans

say "Waiting for the site to answer"
for i in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${APP_PORT}/api/health" >/dev/null 2>&1; then break; fi
  [ "$i" = 60 ] && { dc logs --tail=80 migrate app; fail "The site did not start. The messages above say why."; }
  sleep 3
done
echo "The site is running on 127.0.0.1:${APP_PORT}."

# 5. HTTPS ------------------------------------------------------------------------------
SERVER_IP="$( (curl -fsS -4 --max-time 5 https://api.ipify.org || hostname -I | awk '{print $1}') 2>/dev/null || true)"
DNS_IP="$( (getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}') 2>/dev/null || true)"
DNS_OK=no; [ -n "$DNS_IP" ] && [ "$DNS_IP" = "$SERVER_IP" ] && DNS_OK=yes
WWW_IP="$( (getent ahostsv4 "www.$DOMAIN" | awk 'NR==1{print $1}') 2>/dev/null || true)"

if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
fi

case "$PROXY" in
  caddy)
    say "HTTPS: Souq Mania's own Caddy web server is on ports 80 and 443"
    echo "It gets the certificate by itself as soon as $DOMAIN points at this server."
    ;;
  nginx)
    say "HTTPS: adding the site to the Nginx already running on this server"
    conf=/etc/nginx/sites-available/souqmania.conf
    sed "s/__DOMAIN__/$DOMAIN/g; s/__PORT__/$APP_PORT/g" nginx-site.conf.template > "$conf"
    ln -sf "$conf" /etc/nginx/sites-enabled/souqmania.conf
    nginx -t && systemctl reload nginx
    if [ "$DNS_OK" = yes ]; then
      command -v certbot >/dev/null || { apt-get update -qq && apt-get install -y -qq certbot python3-certbot-nginx; }
      domains=(-d "$DOMAIN"); [ "$WWW_IP" = "$SERVER_IP" ] && domains+=(-d "www.$DOMAIN")
      certbot --nginx --non-interactive --agree-tos --register-unsafely-without-email --redirect "${domains[@]}"
    else
      echo "Skipped the certificate: $DOMAIN does not point at this server ($SERVER_IP) yet. Run this script again once it does."
    fi
    ;;
  host-caddy)
    say "HTTPS: adding the site to the Caddy already running on this server"
    if ! grep -q "Souq Mania (added by souqmania" /etc/caddy/Caddyfile; then
      cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.before-souqmania"
      sed "s/__DOMAIN__/$DOMAIN/g; s/__PORT__/$APP_PORT/g" caddy-host-site.template >> /etc/caddy/Caddyfile
    fi
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy
    ;;
  *)
    say "HTTPS: another program ($OWNER) already uses ports 80/443"
    echo "Point $DOMAIN at http://127.0.0.1:${APP_PORT} in that program, and pass the header"
    echo "X-Real-IP with the visitor's address. Nothing else on the server was changed."
    ;;
esac

say "Done"
if [ "$DNS_OK" != yes ]; then
  echo "Next: in your domain's DNS, add an A record for $DOMAIN and for www.$DOMAIN pointing to $SERVER_IP."
  [ -n "$DNS_IP" ] && echo "      (it points to $DNS_IP at the moment)"
fi
echo "Then open https://$DOMAIN, sign up with your own email, and run:"
echo "  $DEPLOY_DIR/souq make-admin you@example.com"
echo
echo "Save a copy of $DEPLOY_DIR/.env in your password manager now (it holds the keys)."
echo "Everyday commands: $DEPLOY_DIR/souq help"
