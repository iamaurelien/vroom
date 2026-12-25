# Hosted version (on hold)

Paused on 25 December 2026: Vroom stays self-hosted for now. Nothing here is deployed, and this branch is not merged. It is built on PR 29.

**What it does.** `/buy` sends to Stripe Checkout (149 EUR once, 100 cars, both set in `hosting/.env`). Payment creates `<name>.cloud.usevroom.app`: one Vroom and one ingestor per customer, each with its own user id, folder and databases, sharing one Tesla app. Customers consent per category of data, can refuse or stop location, export and delete everything. A full refund closes the account and erases it after 14 days. `src/server/cloud` is the host, `src/server/hosted` the customer side, `hosting/` the Docker setup.

**Tested.** The whole path from the Stripe webhook to deletion, locally, with simulated Stripe and Tesla. About 130 MB of memory per customer (sum of both processes, idle). Not tested: `hosting/smoke.sh` and the Docker image, real Stripe, real Tesla, a real car.

**Before selling.**

- Test PR 29 on a real car, then this with a second one
- Write the privacy policy and the terms, and set the terms' address in Stripe
- Encrypt the server's disk: the Fleet API Agreement asks for it in 9.4.2
- Set up encrypted backups: there are none, and they must follow deletions
- Point `cloud.usevroom.app` and `*.cloud.usevroom.app` to the server
- Report any unauthorised access to Tesla within 48 hours (5.5)
- Tesla can end the agreement at any time without notice, and all stored data must then be deleted (10.2.1, 10.3.6). "Lifetime" has to say so
