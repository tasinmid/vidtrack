# VidTrack

Upload videos in a password-protected dashboard, share each one with a link, and see who watched what.

- **Dashboard (`/admin`)**: upload videos, get a share link for each, turn links off, replace them, or delete videos.
  Each video has its own Overview, Heatmap (click any point to play from there), Viewers, Flags, Activity log and Settings.
- **Share page (`/w/<link>`)**: custom player with no download button. The video streams as AES-128 encrypted chunks
  with links that expire and only work inside the page, plus a moving watermark showing each viewer's code.
- **Live view**: see everyone watching right now, where they are in the video, what they have seen, quality and status,
  updating instantly.
- **Adaptive quality**: each upload is encoded from its own resolution down to 180p (4K60 → 1440p → 1080p → 720p → 480p →
  360p → 240p → 180p). Playback starts at the top quality and drops automatically on slow connections; viewers can also pick one.
- **Telegram alerts** (optional): someone starts or finishes a video, suspicious activity, milestones, a daily summary.
- Only people who open a share link are counted. Your own playback in the dashboard is never recorded.

## Run it on your VPS (AlmaLinux)

Works on AlmaLinux / Rocky / RHEL 8–10 (and most other Linux servers). You need SSH access as root or a sudo user.

```bash
sudo dnf -y install git
git clone https://github.com/tasinmid/vidtrack.git
cd vidtrack
./start.sh
```

`start.sh` does everything:

1. Installs Docker (from Docker's official repo) if it isn't there.
2. Opens ports 80 and 443 in firewalld.
3. Creates `.env` with a random admin password.
4. Picks a free web address: `<your-ip-with-dashes>.sslip.io` (for example `203-0-113-7.sslip.io`).
   sslip.io is a free public DNS service that points that name at your IP. No sign-up, no DNS setup.
5. Builds and starts the app plus Caddy, which gets a free HTTPS certificate automatically.

At the end it prints the dashboard URL and password. The password is also in `.env`.

**If the page doesn't load:** most VPS providers also have a firewall in their web panel ("security group",
"firewall rules"). Allow inbound TCP 80 and 443 there, then run `./start.sh` again.

### Telegram alerts

1. In Telegram, open **@BotFather**, send `/newbot`, choose a name and username, and copy the token.
2. On the server: `nano .env` and set `TELEGRAM_BOT_TOKEN=<the token>`, then run `./start.sh`.
3. In the dashboard go to **Telegram → Connect Telegram**. Telegram opens; press **Start**. Done.

Choose which alerts you get on that page, and mute single videos in their Settings. In the bot chat, `/live` shows who
is watching now, `/stats` shows totals, `/stop` stops alerts.

### 4K videos: time, memory and bandwidth

- **Processing time.** Every quality is encoded one after another. On a typical 4-core VPS a 20-minute 4K60 video takes
  very roughly 1.5–3 hours; the dashboard shows which quality it is on. The share link works once it finishes.
- **Memory.** `ENCODE_THREADS=2` (default) needs about 1 GB for 4K. `start.sh` switches to 1 thread on servers under 2.5 GB
  and adds a 2 GB swap file if the server has none.
- **Bandwidth.** 4K60 streams at about 16–20 Mbit/s, so one viewer watching 20 minutes in 4K uses about 2.5–3 GB of
  transfer. Smooth 4K for one viewer needs the VPS to upload ~25 Mbit/s and the viewer to have ~25 Mbit/s; otherwise the
  player steps down (1080p ≈ 7 Mbit/s, 720p ≈ 4, 480p ≈ 1.8) instead of stopping.
- **Disk.** All qualities together take about 2.3× the 4K version alone: roughly 5.5 GB for a 20-minute 4K60 video.

### Updating

```bash
cd vidtrack && git pull && ./start.sh
```

Your videos and stats live in `storage/` and survive updates and restarts.

### Using your own domain later

Point an A record for, say, `watch.example.com` at the server's IP, wait a few minutes, then:

```bash
DOMAIN=watch.example.com ./start.sh
```

Old `sslip.io` share links stop working after the switch, so switch before you share widely.

Another free option is a [DuckDNS](https://www.duckdns.org) subdomain (`yourname.duckdns.org`): sign in, point it at your
IP, then run `DOMAIN=yourname.duckdns.org ./start.sh`.

### Useful commands

```bash
docker compose logs -f           # live logs (add "app" or "caddy" to filter)
docker compose restart           # restart
docker compose down              # stop (data is kept)
docker compose exec app npm run add-video -- storage/big-file.mp4 "Title"   # add a file already on the server
```

### Backups

Everything lives in `storage/`: the database (`analytics.db`), the encrypted videos, and the signing secret.

## Run it locally (no Docker)

Needs Node 22.13+ and `ffmpeg` on your PATH.

```bash
npm install
npm run build
ADMIN_PASSWORD=secret npm start      # http://localhost:3000/admin
```

Then open http://localhost:3000/admin and upload a video.

### Demo mode (made-up data, no login)

```bash
npm run demo        # http://localhost:3001/admin
```

Uses a separate `storage-demo/` folder with three sample videos and invented viewers, so it never mixes with real data.
Never run demo mode on the public server: it turns the admin login off.

## Settings (`.env`)

| Variable | What it does |
|---|---|
| `DOMAIN` | Web address. Empty = free `<ip>.sslip.io`. |
| `ADMIN_PASSWORD` | Password for `/admin`. Checked on the server; never sent to the browser. `start.sh` makes a random one. |
| `MAX_UPLOAD_MB` | Largest upload allowed from the dashboard (default 5120). |
| `TZ` | Time zone for the daily summary and charts (default `Asia/Dhaka`). |
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather. Empty = no Telegram alerts. |
| `DIGEST_HOUR` | Hour for the daily Telegram summary (default 21). |
| `ENCODE_THREADS` | CPU threads per encode (default 2; 1 on small servers). |
| `PAUSE_ON_BLUR` | `1` (default) pauses and blacks out the video when the viewer leaves the tab or window. `0` turns it off. |
| `TRUST_PROXY` | Which proxies to trust for the visitor's real IP. Already set for the bundled Caddy. |
| `SECRET` | Optional fixed signing secret. If unset, one is generated in `storage/.secret`. |

If you put Cloudflare's orange-cloud proxy in front, every IP will look like a Cloudflare IP. Leave the DNS
record grey (DNS only), or ask for Cloudflare's `CF-Connecting-IP` header to be supported.

## How the numbers are worked out

- **Viewer code / browser**: each browser gets an ID kept in a cookie and in local storage, and a short code
  (e.g. `K7QX`) that is also burned into its watermark.
- **Estimated people**: browsers that show the same device fingerprint from the same IP (incognito windows,
  cleared cookies) are merged into one person. The same person on two different devices still counts as two.
- **Opens**: every page load is one open, numbered per viewer (1st, 2nd, …) with time, IP, location, device.
- **Watched seconds**: the player reports every second that actually plays. Skipped parts are not counted.
- **Replays**: rewinding more than 2 seconds or playing again after the end. Per second, any view beyond a
  viewer's first counts as a replay — this drives the "most replayed" heatmap.
- **Location** comes from an offline GeoIP database bundled with the app (no third-party lookups).

## What the protection does and doesn't do

Blocks:
- Download buttons, right-click save, picture-in-picture, casting.
- Pasting the video link into downloader apps (IDM and similar): links expire after 5 minutes, are tied to the
  browser, and need a header only this player sends. Attempts show up under **Flags**.
- Pulling the whole video quickly: chunks are rate-limited to roughly playback speed. Scrapers get flagged.
- Removing the watermark in developer tools: it is restored and the attempt is logged.

Does not block (no website can without paid DRM):
- **Screen recording.** The watermark identifies who recorded. For real blocking you need DRM
  (Widevine/FairPlay) from a provider such as VdoCipher, Bunny Stream or EZDRM.
- **Screenshots.** Flags are best-effort hints (Print Screen key, Cmd/Win+Shift shortcuts, a screenshot tool
  stealing focus). Phone screenshots and many desktop ones can't be detected.
- A determined technical person who captures the decrypted stream.
