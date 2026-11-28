# VidTrack

Upload videos in a password-protected dashboard, share each one with a link, and see who watched what.

- **Dashboard (`/admin`)**: upload videos, get a share link for each, turn links off, replace them, or delete videos.
  Each video has its own Overview, Heatmap (click any point to play from there), Viewers, Flags, Activity log and Settings.
- **Share page (`/w/<link>`)**: custom player with no download button. The video streams as AES-128 encrypted chunks
  with links that expire and only work inside the page, plus a moving watermark showing each viewer's code.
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
