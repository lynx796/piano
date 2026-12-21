# Deploying to the VPS (piano.lynem.cc)

Everything runs in two containers on the VPS. The **app** (web app plus API, about 60 MB RAM) and the **worker**
(import conversions, about 40 MB idle, up to 3 GB while converting a PDF or a recording, one job at a time). Nginx
on the host terminates TLS with your existing wildcard certificate. No external services are used at runtime: the
worker container has no network at all.

Commands that need `sudo` are marked. Everything else runs as your normal user. That user must be in the
`docker` group, or prefix those commands with `sudo` as well.

## 1. DNS (GoDaddy)

If `lynem.cc` already has a wildcard `*` A record pointing at the VPS, there is nothing to do. Otherwise, in
GoDaddy → *My Products* → *DNS* for `lynem.cc`, add:

| Type | Name    | Value              | TTL    |
|------|---------|--------------------|--------|
| A    | `piano` | the VPS IPv4       | 1 hour |
| AAAA | `piano` | the VPS IPv6 (if it has one) | 1 hour |

Check with `dig +short piano.lynem.cc`.

## 2. Docker

Skip this if Docker with the compose plugin is already installed (`docker compose version`).

```sh
# sudo: install Docker Engine + compose plugin (Debian/Ubuntu)
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"   # then log out and back in
```

## 3. Get the code and configure

```sh
sudo mkdir -p /opt/piano && sudo chown "$USER" /opt/piano     # sudo
git clone https://github.com/lynx796/piano.git /opt/piano
cd /opt/piano
cp .env.example .env
chmod 600 .env
# Set a long admin token (you paste it once on the settings page to create access tokens):
sed -i "s|^PIANO_ADMIN_TOKEN=.*|PIANO_ADMIN_TOKEN=$(openssl rand -base64 33 | tr -d '/+=')|" .env
grep PIANO_ADMIN_TOKEN .env      # keep this somewhere safe (password manager)
```

If the repository is private, clone it with a deploy key or `gh repo clone` instead.

If port 8090 is taken on the VPS, change `PIANO_PORT` in `.env` and in the Nginx file below.

## 4. Build and start

```sh
cd /opt/piano
docker compose up -d --build      # first build: ~10–15 min, worker image ~2.5 GB on disk
docker compose ps                 # app should be "healthy"
curl -s http://127.0.0.1:8090/api/health
```

## 5. Nginx

```sh
sudo cp deploy/nginx-piano.lynem.cc.conf /etc/nginx/sites-available/piano.lynem.cc.conf   # sudo
sudo ln -s /etc/nginx/sites-available/piano.lynem.cc.conf /etc/nginx/sites-enabled/       # sudo
sudoedit /etc/nginx/sites-available/piano.lynem.cc.conf   # check ssl_certificate paths   # sudo
sudo nginx -t && sudo systemctl reload nginx                                              # sudo
```

The wildcard certificate `*.lynem.cc` covers `piano.lynem.cc`. If your Nginx uses `conf.d/` instead of
`sites-enabled/`, copy the file there. If `/etc/nginx/proxy_params` doesn't exist, replace the `include`
lines with:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
```

## 6. First use (iPad)

1. Open `https://piano.lynem.cc` in Safari.
2. **Settings** → paste the admin token → **Create new token**. Save the shown access token (or the QR code /
   sync link) in your password manager. It is shown only once and it *is* your account.
3. Safari → Share → **Add to Home Screen** for a full-screen app that also works offline.
4. **Settings → Calibrate microphone** at your piano (about a minute).
5. On another device: open the sync link, or paste the token under Settings.

To let others create their own tokens without the admin token, set `PIANO_TOKEN_CREATION=open` in `.env` and
run `docker compose up -d`. Per-token limits are in `.env` too.

## Updating

```sh
cd /opt/piano && git pull && docker compose up -d --build
docker image prune -f
```

Open copies of the app update themselves on their next start.

## Backups

All data (database, uploads, converted scores) is in the Docker volume `piano_piano-data`.

```sh
cd /opt/piano
docker compose exec app python -c "import sqlite3; sqlite3.connect('/data/piano.sqlite3').backup(sqlite3.connect('/data/backup.sqlite3'))"
docker run --rm -v piano_piano-data:/data -v "$PWD":/out alpine \
  tar czf /out/piano-backup-$(date +%F).tgz -C /data backup.sqlite3 uploads pieces
```

Restore: stop the stack, extract the archive into the volume, and rename `backup.sqlite3` to `piano.sqlite3`.

## Troubleshooting

- **Logs:** `docker compose logs -f app` / `docker compose logs -f worker`.
- **Microphone doesn't start:** it needs HTTPS (it works on `https://piano.lynem.cc`, not via the IP address) and
  permission under iPad Settings → Safari → Microphone.
- **An import fails:** the piece shows the reason, and *Retry import* runs it again. PDFs need clean, printed
  music. Recordings work best with solo piano.
- **Memory:** `docker stats --no-stream`. The worker's cap is `PIANO_WORKER_MEM` (default 3g). If a big PDF is
  killed by the cap, the job fails cleanly and nothing else is affected.
