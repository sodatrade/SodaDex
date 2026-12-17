# Order service handoff

The original 196 test settlement, dedicated keeper address, ten-second interval
and cumulative gas ceiling remain pinned. The production swap site replaces
the old preview origin. The other allowed origin stays unchanged. The original
read-only development CLI never loads a signer.

## PostgreSQL release

Use Node 22 and PostgreSQL 16. Run npm ci in standalone/orders and
standalone/worker. In standalone/orders run npm run check, npm run test:postgres,
npm run test:cloudflare and node build-host.mjs. The PostgreSQL tests create
a temporary Unix socket cluster and use only synthetic orders and keys.
Package .data/release/{host,migrate}.mjs, postgres.sql and soda-orders.service.
Keep each release immutable under /opt/soda-orders/releases/<commit>.

The production journal belongs to the existing Tokyo PostgreSQL 16 cluster
on /run/postgresql-soda-indexer port 5433. Its retained encrypted volume also
holds the old private SQLite files. Use the operating system peer identity
soda-orders. The service never receives indexer credentials or a database
administrator password. Keep the existing systemd credential sources, loopback
port 8792, state mount and exclusive keeper.lock. The session advisory lock
and serialized operations protect the ledger. A lost session stops the writer.

## One-time cutover from SQLite

1. As cluster administrator, create the dedicated unprivileged role
   "soda-orders" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
   NOBYPASSRLS without a password. Create database soda_orders owned by postgres.
   Revoke all database privileges from PUBLIC and grant CONNECT only to that
   role. Apply postgres.sql in this database with ON_ERROR_STOP. Refuse any
   unexpected pre-existing target. Never change the other database or HBA.
2. Run migrate.mjs rehearse as soda-orders without credentials. It reads a
   consistent SQLite transaction, checks every field including cursors and
   the signed journal, then rolls back. Verify the target is still empty.
3. Disable and stop the old unit. Wait for its process, requests and keeper
   to finish. Recheck the host lock, signer, active release and pending work.
   Run migrate.mjs commit once, followed by migrate.mjs compare on a new
   connection. Both require the old kernel lock. Never force past unfinished
   signed transactions. Revoke INSERT on journal.handoff and journal.keeper_budget
   from the runtime role. Run host.mjs --check with the existing encrypted
   credentials, without an activation file or live listener.
4. Atomically switch the release link and unit, then start one writer. Verify
   the settlement, enabled flags, origins and a read-only lookup. Verify the
   journal counts, advisory lock, keeper progress, mounted volume and service
   restart count. Keep the retired SQLite state private and offline.

## Recovery

Before the new writer can start, a failed cutover may restore the old unit
and release against unchanged SQLite. After starting PostgreSQL-backed
execution, never restart a stale SQLite, Worker or restored journal. Stop and
reconcile the latest ledger, nonces, gas commitments and unresolved attempts
first. A binary rollback must keep current data. The old SQLite files do not
track new orders. This release enables no scheduled backups or automatic
failover. Replace lost host credentials only through the approved signer
recovery process.
