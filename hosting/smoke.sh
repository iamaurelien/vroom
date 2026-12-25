#!/bin/sh
# Starts the hosted stack from the images CI just built (VROOM_VERSION=ci), announces a payment the
# way Stripe does, and checks the customer's own Vroom answers. Needs Docker.
set -eu
cd "$(dirname "$0")"

export VROOM_VERSION=ci DOMAIN=cloud.example.org TESLA_CLIENT_ID=id TESLA_CLIENT_SECRET=secret
export STRIPE_SECRET_KEY=sk_test_x STRIPE_WEBHOOK_SECRET=whsec_smoke HOSTED_SALES=open
export HOSTED_OPERATOR=Smoke HOSTED_CONTACT=a@example.org HOSTED_PRIVACY_URL=https://example.org/privacy
slug=smoke23456
trap 'code=$?; [ $code = 0 ] || docker compose logs; docker compose down; exit $code' EXIT

docker compose build host
docker compose up -d --wait host

fetch() { # HOST PATH [curl options]
  name=$1 path=$2
  shift 2
  docker run --rm --network vroom-hosted_default curlimages/curl:8.11.1 -sf --max-time 5 -H "Host: $name" "$@" "http://host:8780$path"
}

fetch "$DOMAIN" /healthz
body='{"type":"checkout.session.completed","data":{"object":{"id":"cs_test_smoke000001","payment_status":"paid","payment_intent":"pi_1","customer_details":{"email":"a@example.org"},"metadata":{"product":"vroom-hosted","slug":"'$slug'"}}}}'
time=$(date +%s)
sign=$(printf '%s.%s' "$time" "$body" | openssl dgst -sha256 -hmac "$STRIPE_WEBHOOK_SECRET" | sed 's/.* //')
fetch "$DOMAIN" /stripe/webhook -H "Stripe-Signature: t=$time,v1=$sign" -d "$body"

tries=0
until fetch "$slug.$DOMAIN" /healthz | grep version; do
  tries=$((tries + 1))
  [ $tries -lt 20 ]
  sleep 1
done
fetch "$DOMAIN" '/welcome?session=cs_test_smoke000001' | grep "https://$slug.$DOMAIN/setup"

# Runs as its own user, in a folder closed to the others, and its ingestor is up.
docker compose exec -T host sh -c "test \"\$(stat -c '%u %a' /data/tenants/$slug)\" = '100001 700'"
docker compose exec -T host node -e "fetch('http://127.0.0.1:20003/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
docker compose exec -T host node dist/server/cloud/cli.js list | grep "$slug  active"
