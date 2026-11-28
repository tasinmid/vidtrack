#!/usr/bin/env bash
# One-command setup and start for AlmaLinux / Rocky / RHEL 8–10 (also works on other Linux with Docker).
#
#   ./start.sh                         first run: installs Docker, opens the firewall, creates .env, starts everything
#   ./start.sh                         later runs (e.g. after git pull): rebuilds and restarts, keeps your data
#   DOMAIN=watch.example.com ./start.sh    switch to your own domain later
#
# With no domain given it uses a free <your-ip>.sslip.io address, which needs no sign-up or DNS setup.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  \033[36m•\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null || die "Run this as root, or install sudo."
  SUDO="sudo"
fi

# ---------------------------------------------------------------- 1. Docker
bold "1/5  Docker"
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  if command -v dnf >/dev/null 2>&1; then
    info "Installing Docker Engine from Docker's official repository…"
    $SUDO dnf -y install dnf-plugins-core >/dev/null
    if ! $SUDO dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo >/dev/null 2>&1; then
      $SUDO curl -fsSL https://download.docker.com/linux/rhel/docker-ce.repo -o /etc/yum.repos.d/docker-ce.repo
    fi
    # --allowerasing replaces podman/runc packages that AlmaLinux ships and that conflict with Docker.
    $SUDO dnf -y install --allowerasing docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  elif command -v apt-get >/dev/null 2>&1; then
    info "Installing Docker with Docker's convenience script…"
    curl -fsSL https://get.docker.com | $SUDO sh
  else
    die "Could not install Docker automatically on this system. Install Docker Engine + the compose plugin, then re-run."
  fi
fi
$SUDO systemctl enable --now docker >/dev/null 2>&1 || true
DOCKER="docker"
docker info >/dev/null 2>&1 || DOCKER="$SUDO docker"
$DOCKER info >/dev/null 2>&1 || die "Docker is installed but not running. Try: sudo systemctl start docker"
info "$($DOCKER --version)"

# ---------------------------------------------------------------- 2. Firewall
bold "2/5  Firewall"
if command -v firewall-cmd >/dev/null 2>&1 && $SUDO firewall-cmd --state >/dev/null 2>&1; then
  $SUDO firewall-cmd --permanent --add-service=http --add-service=https >/dev/null
  $SUDO firewall-cmd --permanent --add-port=443/udp >/dev/null
  $SUDO firewall-cmd --reload >/dev/null
  info "Opened ports 80 and 443 in firewalld."
else
  info "firewalld is not running; nothing to open here."
fi
warn "If your VPS provider has its own firewall / security group, allow TCP 80 and 443 there too."

# Something else (Apache, nginx…) already on port 80/443 would stop Caddy from starting.
if command -v ss >/dev/null 2>&1; then
  busy=$($SUDO ss -ltnp 2>/dev/null | awk '$4 ~ /:(80|443)$/ && $0 !~ /docker-proxy/' || true)
  [ -n "$busy" ] && warn "Another program is using port 80 or 443:" && echo "$busy" && warn "Stop it (for example: sudo systemctl disable --now httpd nginx) and re-run."
fi

# 4K encoding needs memory. On small servers, add a swap file so an encode can't crash the server.
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
SWAP_MB=$(awk '/SwapTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 4000 ] && [ "$SWAP_MB" -lt 1000 ] && [ ! -f /swapfile ]; then
  info "Only ${MEM_MB} MB RAM and no swap: adding a 2 GB swap file (/swapfile) as a safety net for video encoding."
  $SUDO fallocate -l 2G /swapfile 2>/dev/null || $SUDO dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  $SUDO chmod 600 /swapfile && $SUDO mkswap /swapfile >/dev/null && $SUDO swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
fi

# ---------------------------------------------------------------- 3. Settings (.env)
bold "3/5  Settings"
public_ip() {
  curl -fsS4 --max-time 5 https://api.ipify.org 2>/dev/null || curl -fsS4 --max-time 5 https://ifconfig.me 2>/dev/null || true
}
setvar() { # setvar KEY VALUE  (adds or replaces a line in .env)
  if grep -q "^$1=" .env 2>/dev/null; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}

if [ ! -f .env ]; then
  cp .env.example .env
  setvar ADMIN_PASSWORD "$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | head -c 20)"
  setvar DOMAIN ""
  info "Created .env with a random admin password."
fi
# One-time upgrade of settings made by older versions: faster processing, no pausing when the viewer switches apps.
if ! grep -q '^SETTINGS_VERSION=' .env; then
  grep -q '^ENCODE_THREADS=2$' .env && setvar ENCODE_THREADS auto && info "ENCODE_THREADS: 2 → auto (uses all CPU cores when there is enough memory)"
  grep -q '^PAUSE_ON_BLUR=1$' .env && setvar PAUSE_ON_BLUR 0 && info "PAUSE_ON_BLUR: 1 → 0 (video keeps playing when viewers switch apps)"
  setvar SETTINGS_VERSION 2
fi
# Add any settings introduced by newer versions (keeps your existing values).
while IFS= read -r line; do
  key=${line%%=*}
  case "$line" in ''|\#*) continue ;; esac
  grep -q "^$key=" .env || { echo "$line" >> .env; info "Added new setting $key to .env"; }
done < .env.example
if [ -n "${DOMAIN:-}" ]; then
  setvar DOMAIN "$DOMAIN"
fi
CUR_DOMAIN=$(grep '^DOMAIN=' .env | cut -d= -f2- || true)
if [ -z "$CUR_DOMAIN" ] || [ "$CUR_DOMAIN" = "watch.example.com" ]; then
  IP=$(public_ip)
  [ -n "$IP" ] || die "Could not find this server's public IPv4 address. Run again with DOMAIN=your.domain ./start.sh"
  CUR_DOMAIN="${IP//./-}.sslip.io"
  setvar DOMAIN "$CUR_DOMAIN"
  info "Using free address $CUR_DOMAIN (points to $IP, no setup needed)."
fi
# Small servers encode with one thread so 4K fits in memory (slower, but safe).
if [ "$MEM_MB" -lt 2500 ] && grep -qE '^ENCODE_THREADS=(2|auto)$' .env; then
  setvar ENCODE_THREADS 1
  info "Small server (${MEM_MB} MB RAM): set ENCODE_THREADS=1."
fi
chmod 600 .env
mkdir -p storage

# Check the domain points at this server.
IP=${IP:-$(public_ip)}
RESOLVED=$(getent ahostsv4 "$CUR_DOMAIN" 2>/dev/null | awk 'NR==1{print $1}' || true)
if [ -z "$RESOLVED" ]; then
  warn "$CUR_DOMAIN does not resolve yet. If you just set up DNS, wait a few minutes."
elif [ -n "$IP" ] && [ "$RESOLVED" != "$IP" ]; then
  warn "$CUR_DOMAIN points to $RESOLVED, but this server is $IP. HTTPS will fail until DNS points here."
else
  info "$CUR_DOMAIN points to this server."
fi

# ---------------------------------------------------------------- 4. Build and start
bold "4/5  Building and starting (first time takes a few minutes)"
$DOCKER compose up -d --build --remove-orphans
$DOCKER image prune -f >/dev/null 2>&1 || true

# ---------------------------------------------------------------- 5. Wait until it answers
bold "5/5  Waiting for HTTPS"
ok=""
for _ in $(seq 1 45); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "https://$CUR_DOMAIN/api/admin/me" || true)
  if [ "$code" = "401" ] || [ "$code" = "200" ]; then ok=1; break; fi
  sleep 4
done

PASS=$(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2-)
echo
if [ -n "$ok" ]; then
  bold "✅ Running"
else
  warn "Not answering on HTTPS yet. The certificate may still be on its way. Check with:"
  echo "      $DOCKER compose logs -f caddy app"
fi
echo
echo "   Dashboard:  https://$CUR_DOMAIN/admin"
echo "   Password:   $PASS     (stored in .env)"
echo
echo "   Upload a video in the dashboard to get its share link."
if ! grep -q '^TELEGRAM_BOT_TOKEN=.\+' .env; then
  echo "   Telegram alerts: add TELEGRAM_BOT_TOKEN to .env (see the dashboard's Telegram page), then run ./start.sh again."
fi
echo "   Update later:  git pull && ./start.sh"
echo "   Logs:          $DOCKER compose logs -f"
echo "   Stop:          $DOCKER compose down"
