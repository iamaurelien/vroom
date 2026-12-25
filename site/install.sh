#!/bin/sh
# Installs or updates Vroom:  curl -fsSL https://usevroom.app/install.sh | sh
# Everything lands in one folder (~/vroom by default). Run it again to update.
#
# Optional variables: VROOM_DIR, VROOM_DOMAIN, DUCKDNS_TOKEN, VROOM_VERSION, VROOM_COMPOSE_URL.
set -eu

COMPOSE_URL="${VROOM_COMPOSE_URL:-https://usevroom.app/compose.yml}"
DIR="${VROOM_DIR:-$HOME/vroom}"

say() { printf '%s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }
# The script itself arrives on stdin, so questions go through the terminal.
ask() {
  if ! (exec </dev/tty) 2>/dev/null; then fail "$2"; fi
  printf '%s ' "$1" >/dev/tty
  IFS= read -r REPLY </dev/tty || REPLY=""
}

# Wrapped in a function so that a download cut halfway never runs half a script.
main() {
  [ "$(uname -s)" = Linux ] || fail "Vroom needs a Linux machine that stays on (a small VPS, a NAS or a Raspberry Pi)."
  case "$(uname -m)" in
    x86_64 | amd64 | aarch64 | arm64) ;;
    *) fail "this processor ($(uname -m)) is not supported. Vroom needs a 64-bit system." ;;
  esac
  command -v curl >/dev/null || fail "curl is missing."

  SUDO=""
  if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi

  if ! command -v docker >/dev/null; then
    ask "Docker is missing. Install it now? [Y/n]" "Docker is missing: https://docs.docker.com/engine/install/"
    case "$REPLY" in [nN]*) fail "Vroom needs Docker." ;; esac
    script=$(mktemp)
    curl -fsSL https://get.docker.com -o "$script"
    $SUDO sh "$script"
    rm -f "$script"
  fi
  DOCKER="docker"
  if ! docker info >/dev/null 2>&1; then
    DOCKER="$SUDO docker"
    $DOCKER info >/dev/null 2>&1 || fail "Docker is installed but not running."
  fi
  $DOCKER compose version >/dev/null 2>&1 || fail "Docker Compose is missing: https://docs.docker.com/compose/install/"

  mkdir -p "$DIR"
  cd "$DIR"

  if [ -f .env ]; then
    say "Updating Vroom in $DIR"
    domain=$(sed -n 's/^DOMAIN=//p' .env)
    [ -n "$domain" ] || fail "$DIR/.env has no DOMAIN."
  else
    say "Installing Vroom in $DIR"
    configure
  fi

  curl -fsSL "$COMPOSE_URL" -o compose.yml.new || fail "could not download $COMPOSE_URL"
  mv compose.yml.new compose.yml

  say "Downloading..."
  # Named one by one: `vroom` shares the image of `init`, which may have to be built below.
  $DOCKER compose pull --quiet mosquitto fleet-telemetry signer caddy ||
    fail "could not download the Docker images."
  if ! $DOCKER compose pull --quiet init ingestor 2>/dev/null; then
    say "No published image, building from source (a few minutes)..."
    $DOCKER compose build --quiet init ingestor || fail "the build failed."
  fi

  say "Starting..."
  if ! $DOCKER compose up -d --remove-orphans --wait --wait-timeout 120 vroom >start.log 2>&1 ||
    ! $DOCKER compose up -d --remove-orphans >>start.log 2>&1; then
    cat start.log >&2
    fail "Vroom did not start. If a port is already in use, stop the program that uses 80, 443 or 8443."
  fi
  rm -f start.log
  # Config files are rewritten in place on update, so reload the services that read them.
  $DOCKER compose restart caddy fleet-telemetry >/dev/null 2>&1 || true

  say "Waiting for https://$domain (first certificate, up to 2 minutes)..."
  ready=""
  i=0
  while [ "$i" -lt 24 ]; do
    # --resolve: many home routers cannot reach their own public address from inside.
    if curl -fsS --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/healthz" >/dev/null 2>&1; then
      ready=1
      break
    fi
    i=$((i + 1))
    sleep 5
  done
  if [ -z "$ready" ]; then
    say ""
    say "https://$domain does not answer yet. Usual causes:"
    say "- the name does not point to this machine"
    say "- ports 80, 443 and 8443 are closed in your router or your host's firewall"
    say "- a typo in the address: delete $DIR/.env to type it again"
    say "Fix it, then run this command again."
    exit 1
  fi

  say ""
  if link=$($DOCKER compose exec -T vroom node dist/server/cli.js setup-link 2>/dev/null); then
    say "Vroom is ready. Open this link to finish (valid 1 hour, keep it to yourself):"
    say ""
    say "  $link"
  else
    say "Vroom is up to date: https://$domain"
  fi
  say ""
}

configure() {
  domain="${VROOM_DOMAIN:-}"
  if [ -z "$domain" ]; then
    say ""
    say "Vroom needs a web address. No domain? Create a free one on https://www.duckdns.org"
    ask "Address (example: my-car.duckdns.org):" "set VROOM_DOMAIN to your address."
    domain="$REPLY"
  fi
  domain=$(printf '%s' "$domain" | tr '[:upper:]' '[:lower:]' | sed 's|^https\{0,1\}://||; s|/.*$||; s|[[:space:]]||g')
  printf '%s' "$domain" | grep -Eq '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$' ||
    fail "\"$domain\" is not a valid address."

  token=""
  name=""
  case "$domain" in
    *.duckdns.org)
      token="${DUCKDNS_TOKEN:-}"
      if [ -z "$token" ]; then
        ask "DuckDNS token (shown at the top of duckdns.org):" "set DUCKDNS_TOKEN."
        token=$(printf '%s' "$REPLY" | tr -d '[:space:]')
      fi
      case "$token" in "" | *[!A-Za-z0-9-]*) fail "that does not look like a DuckDNS token." ;; esac
      name=${domain%.duckdns.org}
      name=${name##*.}
      # Through stdin, so the token does not show up in the process list.
      answer=$(printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip="\n' "$name" "$token" | curl -fsS -K - || true)
      [ "$answer" = OK ] || fail "DuckDNS refused this name and token."
      ;;
  esac

  zone=$(cat /etc/timezone 2>/dev/null || readlink /etc/localtime 2>/dev/null | sed 's|.*/zoneinfo/||' || true)
  # Servers are often left on UTC. Vroom then uses the browser's time zone instead.
  case "$zone" in UTC | Etc/* | *[!A-Za-z0-9_/+-]*) zone="" ;; esac

  umask 077
  {
    say "DOMAIN=$domain"
    [ -z "$zone" ] || say "TIME_ZONE=$zone"
    [ -z "${VROOM_VERSION:-}" ] || say "VROOM_VERSION=$VROOM_VERSION"
    if [ -n "$token" ]; then
      say "COMPOSE_PROFILES=duckdns"
      say "DUCKDNS_NAME=$name"
      say "DUCKDNS_TOKEN=$token"
    fi
  } >.env
  umask 022
}

main
