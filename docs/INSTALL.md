# Install Vroom

```sh
curl -fsSL https://usevroom.app/install.sh | sh
```

Run it on a 64-bit Linux machine that stays on. It offers to install Docker, asks for a web address, then prints a link. The app takes over from there:

1. Create your passkey
2. Create your Tesla app, with values to copy, and paste its Client ID and Client Secret
3. Sign in with Tesla
4. Approve the key in the Tesla app

## What Tesla requires, and what it does not

| Requirement                                         | Why                                                                                                                        |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Your own Tesla developer app, with a payment method | Tesla disables apps without one. It credits $10 a month to small apps                                                      |
| A web address with HTTPS                            | Tesla checks a public key on it, and it must stay online. A free DuckDNS name is enough                                    |
| A machine the car can reach on port 8443            | The car streams straight to it, with its own certificate. HTTP tunnels such as Cloudflare Tunnel do not work for this port |
| A key approved in the Tesla app                     | The car only accepts a signed configuration                                                                                |

Vroom handles the rest: key pair, certificates, partner registration, signing, sign-in tokens and yearly renewal.

At home, forward ports 80, 443 and 8443 to the machine on your router. Some providers share one address between customers (CGNAT), which makes this impossible: use a small VPS instead.

Vehicles in China use a separate Tesla service and are not supported by the guided setup.

## Update

Run the install command again. Keys, history and settings are kept.

## Backup

Everything is in `~/vroom`: `.env` and `data/`. The history of your trips is `data/history/vehicle.db`. To copy it safely, stop Vroom first:

```sh
cd ~/vroom
docker compose stop
sudo tar czf ~/vroom-backup.tgz .env compose.yml data
docker compose start
```

The archive holds your location history, your Tesla credentials and the private key your car trusts. Keep it private.

## Lost access

If you lost your passkey, reset it on the machine, then print a new link:

```sh
cd ~/vroom
docker compose exec vroom node dist/server/cli.js reset-passkeys --confirm
docker compose exec vroom node dist/server/cli.js setup-link
```

## No data

The car sends data when it is awake, so take a short drive first. Then check, from another network, that port 8443 answers:

```sh
openssl s_client -connect my-car.duckdns.org:8443 </dev/null
```

`CONNECTED` means the port is open. If not, look at your router, or at your VPS provider's firewall.

## Remove

In the app, **Settings → Tesla → Disconnect** stops the stream. Then, in `~/vroom`, `docker compose down`. The `data` folder stays until you delete it. Remove the key from the car's **Locks** screen.

## Options

Set them before the command, or in `~/vroom/.env` afterwards.

| Variable        | Use                                                                                  |
| --------------- | ------------------------------------------------------------------------------------ |
| `VROOM_DOMAIN`  | Web address, to skip the question                                                    |
| `DUCKDNS_TOKEN` | DuckDNS token, to skip the question                                                  |
| `VROOM_DIR`     | Folder, `~/vroom` by default                                                         |
| `VROOM_VERSION` | Image version, `latest` by default                                                   |
| `TIME_ZONE`     | In `.env`. By default the machine's, or your browser's when the machine is on UTC    |
| `VROOM_NET`     | In `.env`. First three numbers of the private Docker network, `172.31.87` by default |
