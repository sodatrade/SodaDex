# Order service handoff

The original 196 test settlement, dedicated keeper address, ten-second interval
and cumulative gas ceiling remain pinned. The production swap site replaces
the old preview origin. The other allowed origin stays unchanged. The original
read-only development CLI never loads a signer.

Use Node 22. Install the locked packages in standalone/orders and standalone/worker.
Run npm run check, npm run test:cloudflare and node build-host.mjs from this
directory. The generated host and restore scripts are under .data/release.
Use a private root-owned release on the Tokyo host, with a dedicated unprivileged
soda-orders account. Keep the state directory private on the retained encrypted
volume. The order service listens only on 127.0.0.1 port 8792. The public API uses
this service for /api/orders. Route only /v1/status and /v1/orders including
individual order IDs to this port for the independent API.

## Before activation

1. Verify the original execution parameters and the live single DO identity.
   Record the exact prior deployment and keep its bindings. Confirm that both
   the selector and the current deployment point to the same contract.
2. Provision the original encrypted keystore and its password as separate
   encrypted systemd credentials. Never log either one. Run host.mjs --check
   under the isolated service identity with those credentials and no activation
   file. This checks the keeper address and public settlement constants only.
3. Rehearse the restore from a private, WAL-recovered copy of a bookmarked DO
   export. Run restore.mjs with a private input and a fresh destination.
   Verify all six tables, pagination rowids, signer, journal and cumulative
   budget. Keep the source, checksum and recovery receipt private.
4. Deploy cloudflare/frozen.ts with the existing class, DO migration history,
   variables and secret retained. Verify 100% traffic, a 503 ORDERS_MIGRATING
   response and an idle alarm. Verify the six business tables are unchanged
   across two complete exports after draining in-flight work. Reconcile
   unresolved nonces before proceeding. Never submit a test order.
5. Restore the final export as above. Verify the database owner and mode
   0600. Install the service unit with an atomic release symlink. Only now
   create the root-only active credential containing soda-orders-196-single-writer.
   Start one service. Verify the pinned settlement, readiness, empty maker
   lookup, origin handling and recovery counts before enabling on boot.

## Recovery

Before AWS activation, the previous Cloudflare version may be rolled back.
Perform an authorized status read to reschedule work and verify the actor.
After activation stop the systemd unit and verify process exit before removing
the activation credential. Removing the file alone cannot interrupt a running
service. Roll back the binary against current AWS state. Never resume a stale
Cloudflare actor after new activity. A reverse migration requires a fresh
private reconciliation of the latest order journal and nonces.
