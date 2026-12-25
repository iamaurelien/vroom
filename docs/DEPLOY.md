# Production deployment

Step-by-step guide to deploy Vroom behind Caddy on the same host as the read-only telemetry ingestor, without exposing the dashboard port publicly.

This guide is generic. Replace `example.duckdns.org` with your hostname. Do not commit real `.env` values, keys, or certificates.

## Network

Caddy typically runs in its own Docker Compose project on a **bridge** network. The telemetry ingestor listens only on the host’s `127.0.0.1:8787`, which a bridge container cannot reach.

- Vroom runs on the **host network** (`network_mode: host` in Docker, or a systemd unit) so it can reach `127.0.0.1:8787`.
- It never listens on `0.0.0.0` or on a public address (both are refused by `config.ts`; a public address requires `ALLOW_PUBLIC_BIND=1`).
- It binds the **Docker bridge gateway** address (the address the host has on a Docker bridge). `127.0.0.1` is not reachable from a container (that is the container’s own loopback). Two options:
  - `HOST=172.17.0.1`: the `docker0` gateway, which is what `host-gateway` usually resolves to (confirm with `ip -4 addr show docker0`). Caddy reaches it via `host.docker.internal:8790` if you set `extra_hosts: ["host.docker.internal:host-gateway"]`.
  - `HOST=<gateway of Caddy’s compose network>` (for example `172.18.0.1`): no `extra_hosts` entry is needed, but `reverse_proxy` must target that IP and the dashboard is then reachable only from that network.
- Fleet Telemetry on its own TLS port (often `:8443` published to the container’s 443) is a separate listener and is not affected.

## 1. Production `.env`

Create `.env` at the repository root (mode `600`, never committed):

```env
HOST=172.17.0.1
PORT=8790
UPSTREAM_URL=http://127.0.0.1:8787
UPSTREAM_TIMEOUT_MS=5000

ORIGIN=https://example.duckdns.org
RP_ID=example.duckdns.org
RP_NAME=Vroom
APP_NAME=Vroom
APP_SHORT_NAME=Vroom
OWNER_DISPLAY_NAME=Owner
LOCALE=en-US
TIME_ZONE=UTC

COOKIE_SECURE=true
SESSION_TTL_DAYS=365
SESSION_RENEW_AFTER_HOURS=24
ALLOW_ADDITIONAL_PASSKEYS=true

# REPLACE ME: EXACT subnet of Caddy’s compose network (see below).
TRUSTED_PROXIES=172.18.0.0/16
DATA_DIR=/app/data
SERVE_STATIC=true
LOG_LEVEL=info

# Optional: Web Push notifications (VAPID, iOS 16.4+ Home Screen PWA).
# Leave all three unset to disable push notifications.
# Generate directly into .env with mode 600 (never prints the private key):
#   docker compose exec vroom node dist/server/cli.js vapid-generate /app/data/vapid.env --subject mailto:you@example.com
# VAPID_PUBLIC_KEY=
# VAPID_PRIVATE_KEY=
# VAPID_SUBJECT=mailto:you@example.com
# PUSH_POLL_INTERVAL_MS=60000
# WEATHER_API_URL=https://api.open-meteo.com/v1/forecast
```

> **`TRUSTED_PROXIES`:** any address in this list can set `X-Forwarded-For`, and therefore bypass rate limits and spoof client IPs in logs. `172.16.0.0/12` covers **every** Docker bridge on the host. Do not use it. Read the subnet of Caddy’s compose network:
>
> ```sh
> docker network ls
> docker network inspect <caddy_network> --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'
> ```
>
> For a **systemd** deployment (no Docker), use `DATA_DIR=/srv/vroom/data`, `STATIC_DIR=/srv/vroom/dist/web` and `GEONAMES_PATH=/srv/vroom/data/geonames/cities500.sqlite.gz` (without it, city names are missing).

## 2. Option A: Docker Compose (recommended)

```sh
docker compose up -d --build
```

The container runs as uid 1000. A short-lived `data-permissions` container gives it ownership of `./data` before each start, so this works from any account, root included.

From the host:

```sh
curl -fsS http://172.17.0.1:8790/healthz
# Expected: {"ok":true}
```

Once Caddy is reloaded (step 4), check `TRUSTED_PROXIES`: in the dashboard logs (`docker compose logs vroom`), `clientIp` on requests should be the visitor’s public IP, not `172.18.0.x`. If it shows Caddy’s container IP, `TRUSTED_PROXIES` does not contain Caddy’s subnet and every visitor shares one rate-limit bucket.

### Option B: systemd

```sh
npm ci
npm run build
id vroom >/dev/null 2>&1 || sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin vroom
sudo install -d -o vroom -g vroom -m 700 data
sudo cp deploy/vroom.service /etc/systemd/system/vroom.service
sudo systemctl daemon-reload
sudo systemctl enable --now vroom
```

## 3. Firewall

If UFW / iptables filters `INPUT`, allow only Caddy’s Docker subnet to reach `172.17.0.1:8790` — not all of `172.16.0.0/12`:

```sh
# REPLACE ME: same subnet as TRUSTED_PROXIES (step 1).
sudo ufw allow from 172.18.0.0/16 to 172.17.0.1 port 8790 proto tcp
```

Confirm that nothing on the public internet can reach port `8790`.

## 4. Caddy

Keep the Tesla Fleet API public-key handler **first**. Only replace the catch-all that would otherwise 404:

```yaml
# In Caddy’s compose file
services:
  caddy:
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

```caddyfile
example.duckdns.org {
	# Existing, unchanged. MUST stay first.
	handle /.well-known/appspecific/com.tesla.3p.public-key.pem {
		# ... existing directives ...
	}

	# Replace: handle { respond "Not found" 404 }
	handle {
		reverse_proxy host.docker.internal:8790
	}
}
```

Reload Caddy, then verify the public key still responds:

```sh
curl -I https://example.duckdns.org/.well-known/appspecific/com.tesla.3p.public-key.pem
```

A ready-made Caddyfile template also lives in `telemetry/caddy/Caddyfile.example`.

## 5. Register the first passkey

Initial enrolment uses **reverse pairing** (no secret leaves the server):

1. The owner opens `https://example.duckdns.org` on their phone in Safari. A short 8-character code (`XXXX-XXXX`, valid 10 minutes) is shown.
2. The owner reads that code to the operator, who approves it on the server (the approval stays valid for 5 minutes). **Never approve a code you did not see with your own eyes on the owner’s screen**: anyone can open `/setup` and display a code, and approving a third party’s code would let their browser create the first passkey. When in doubt, `list-setup-requests` shows the creation time and browser hint (`requester=`) of each request.
   - **Docker** (preferred: the code is passed on stdin with `approve-setup -`, so it does not appear in `ps`; `-T` disables a pseudo-TTY so stdin is forwarded):

     ```sh
     echo <CODE> | docker compose exec -T vroom node dist/server/cli.js approve-setup -
     ```

   - **systemd:**

     ```sh
     echo <CODE> | sudo node --env-file=.env dist/server/cli.js approve-setup -
     ```

3. On the phone, the screen switches to “Code approved — create your passkey”. The owner confirms with Face ID (or the platform prompt), then adds the app to the home screen (**Share → Add to Home Screen** on iOS).

Once signed in, the owner can add a **backup passkey** from **Settings** (if `ALLOW_ADDITIONAL_PASSKEYS=true`).

Useful commands:

```sh
docker compose exec vroom node dist/server/cli.js list-setup-requests
docker compose exec vroom node dist/server/cli.js list-passkeys
docker compose exec vroom node dist/server/cli.js reset-passkeys --confirm
node dist/server/cli.js vapid-generate .env --subject mailto:you@example.com
```

`reset-passkeys --confirm` deletes every passkey, session and pending pairing request, and reopens `/setup`. `vapid-generate <FILE>` generates a P-256 VAPID keypair for Web Push, appends `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` to `<FILE>` with mode `600`, and prints only the public key.

## 6. Backup and rollback

| File                                                                 | Holds                                                   | If lost                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------- |
| `telemetry/data/vehicle.db`                                          | Every trip, charge, parking session and battery reading | **Gone for good**: Tesla does not keep this history for you |
| `data/auth.sqlite`                                                   | Passkeys, settings, places, manual charge costs         | Set up again by hand                                        |
| `data/shares.sqlite`                                                 | Live-tracking links                                     | Create new links                                            |
| `.env`, `telemetry/.env`, `telemetry/certs/`, your Tesla private key | Configuration and keys                                  | Reconfigure, and push the telemetry config again            |

Copy the databases with `sqlite3`, not `cp`, so a backup taken while Vroom runs is consistent. Run from the repository root:

```sh
umask 077
mkdir -p ~/vroom-backup
sudo sqlite3 telemetry/data/vehicle.db ".backup '$HOME/vroom-backup/vehicle.db'"
sudo sqlite3 data/auth.sqlite ".backup '$HOME/vroom-backup/auth.sqlite'"
```

These files contain your location history: keep the copy private, and on another machine.

To roll back:

1. In the Caddyfile, replace `reverse_proxy host.docker.internal:8790` with the previous `respond "Not found" 404` and reload Caddy.
2. Stop the dashboard (`docker compose down` or `sudo systemctl stop vroom`).
3. Restore the `auth.sqlite` backup if you need the previous passkeys.
