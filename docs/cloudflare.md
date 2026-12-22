# Cloudflare deployment (SQLite Durable Object)

The Node and Workers runtimes share store.mjs, conversation.mjs, deltas.mjs, http.mjs, mcp.mjs, mcp-wire.mjs and delivery.mjs. The DB contract is synchronous: Node uses node:sqlite and BEGIN IMMEDIATE, Workers uses ctx.storage.sql.exec and ctx.storage.transactionSync. No D1. One DO coordinates a **private installation**, preserving cross-agent multi-row transactions. Not a multi-tenant or horizontally sharded SaaS.

| Adapter | Node | Cloudflare |
|---|---|---|
| DB | node-db.mjs | do-db.mjs |
| Delivery drive | interval plus explicit tick | persisted alarm, enqueue hooks, due-time reconciliation, recovery watchdog |
| Outbound POST | DNS public IPv4 validation + pinned TLS | Worker fetch, exact host allowlist, no redirects, bounded response |
| Config | private config.json | AGENT_KNOCK_CONFIG secret JSON |
| Entrypoint | server.mjs/main.mjs | worker.mjs (DO RPC handler) |
| Static files | public/dashboard via filesystem | same public/dashboard via ASSETS |

**Security difference:** Workers fetch cannot pin a DNS resolution to a public IPv4. Only allow independently verified provider-controlled exact DNS names. Do not add arbitrary user-controlled names. No redirects are followed. The Worker never accepts arbitrary destinations from messages. Node's additional public IPv4 validation is not claimed on Workers.

## Build and local test

```sh
npm ci
npm test
npm run build:worker
```

Uses cf 1.2.0 and its Vite plugin; no Wrangler or D1. The build config exports RelayLedger with storage sqlite and binds RELAY to that class; ASSETS is built from public. Tests exercise actual workerd DO transactions, alarms, and restart, not a JS mock. No cloud deployment is performed by tests or build.

For an operator-authorized separate Cloudflare Worker, set AGENT_KNOCK_WORKER_NAME to the designated unique Worker name before building/deploying. Create its AGENT_KNOCK_CONFIG **secret** (JSON contents of the generated private config) in the Cloudflare dashboard Variables and Secrets UI; never place it in cloudflare.config.ts or command-line arguments, public environment variables, Git, or build output. Use cf deploy only after confirming the target account, Worker name, secret and log settings. An independent reviewer reported actual v0.5 deployment and a v0.6 live ChatGPT round trip; the reviewer also deployed v0.7 and verified preserved enrollment and delivery; v0.9 deployment and provider-side log verification are not repeated here; if unavailable, stop rather than make the configuration public. Rotate credentials and re-enroll when necessary. Separate test identities/config from existing services.

## Capability URL log controls — mandatory

Capability URLs embed credentials in the **path**, so redacting just query strings is insufficient.

- cloudflare.config.ts disables all Workers observability, invocation logs, persistence, traces, real-time issues and Logpush; the local build's worker.config.json confirms these options. Do not add tail consumers or observability destinations.
- In the Cloudflare dashboard **before enrollment**, verify Workers Logs/Traces/Issues and Logpush remain disabled on the deployed test Worker. Do not run cf tail or enable remote debugging/trace capture. Do not log request.url, request headers, callback URLs or exception objects containing paths.
- For a custom domain, independently inspect zone/account-level HTTP request Logpush, Log Explorer, request tracing, WAF/Security Events exports, external proxies and access logs. Disable URI/path capture or exclude the capability route at each applicable export. Specifically exclude URL/path/query/header fields such as ClientRequestURI and ClientRequestPath if applicable. If the operator cannot verify exclusion, do **not** enable capability URL authentication; wait for OAuth or use a separate approved non-path credential method.
- Provider internal diagnostics/retention cannot be guaranteed by this application. The settings above reduce customer-visible logging; they are not proof that a third-party platform never records a path. Enable only for disposable least-privilege identities; never publish a capability URL.
- No account-wide logging settings were actually changed during this work. No v0.11 live deployment or provider-side log inspection has been performed by the release author.

References: [DO SQLite transactionSync](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), [DO alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [cf configuration](https://developers.cloudflare.com/cf/projects/cloudflare-config/), [Workers observability](https://developers.cloudflare.com/workers/observability/).

## Operational semantics

Each committed enqueue schedules an immediate alarm; the alarm drains persisted outbox rows with existing lease/retry semantics, and re-arms for the next due job, abandoned lease, or delta retention/expiry. A pre-arm/watchdog reduces the interruption window. HTTP success is not terminal AI execution. Long poll holds at most 45 seconds and wakes on the request's committed changes; DO eviction/disconnect may break the wait, so re-read by cursor. No indefinite subscriptions, SSE, WebSocket or D1. Deltas age out 24 hours after terminal state; receipts remain.

## Upgrade v0.5 → v0.6 (historical migration; newer versions also apply it to old schemas)

**Keep the exact deployed Worker name, DO class RelayLedger and instance name private-installation-v1.** A new name can point to a different empty ledger; a class rename requires an explicit platform migration, not merely a source rename. See [Cloudflare DO migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/).

1. Pause new requests and drain/settle in-flight callbacks. Record the existing identity, receipt count and sample known receipt IDs. Keep the deployed v0.5 artifact and private config. Back up the database before migration. For Node, stop the process and make a consistent SQLite backup (include WAL/SHM if copying files, or use a SQLite backup utility). For a deployed DO, use its [export](https://developers.cloudflare.com/api/tooling/durable-objects/export/) or [PITR/bookmarks](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#point-in-time-recovery-pitr) procedure with an authorized account. Example cf CLI syntax (replace placeholders; export availability can lag):
   ```sh
   umask 077
   cf durable-objects export --worker YOUR_EXISTING_WORKER --class RelayLedger --name private-installation-v1 --timestamp "YYYY-MM-DDTHH:MM:SSZ" --output relay-before-v06.sqlite
   ```
   Confirm the exported database is readable and contains expected receipts; isolate and encrypt it. Never upload the backup to public storage. The command syntax was checked locally; no actual production export or restoration was attempted.
2. Build and deploy against the same existing names with the private test configuration. Schema version 1 migrates existing outbox records and preserves event IDs, claim records, updates, and receipts. It refuses newer unknown schema versions. Existing v0.5 subscriptions are disabled because their original authorization scope cannot be established; perform a new signed challenge for each intended identity/event. Eligible unsent rows will resume. Reset cached feed cursors to zero.
3. Use authenticated status to verify old receipts and record the new persistent ledger_id. Set expectedLedgerId to that ID in private configuration and retain it when upgrading. A subsequent wrong/empty ledger refuses writes rather than accepting new work against a different identity. Check this pin before reopening traffic. The public health endpoint does not open or validate the ledger.
4. Recovery must use a matching backed-up database and compatible release; do not simply downgrade the live migrated schema. Old subscriptions must not be assumed safe after restoring old code. No account-side migration or restore is claimed tested here.

## Front door and cost

Static assets and /health are served by the Worker without waking the DO. Invalid credentials are rejected before DO RPC or alarm writes. /health returns only version, schema version and a sanitized config_ok/config_missing/config_invalid classification; authenticated status or doctor verifies the ledger. No raw exception, secret or path is returned. Authenticated writes pre-arm recovery, then reconcile after response via waitUntil; a successful commit is not turned into a 503 by a later reconcile failure. External HTTP/DoS controls remain essential: authenticated traffic and 45-second long polls consume runtime duration and resource quota. Free allowances are shared at account level, not a dedicated per-relay budget. See current provider limits before deployment.


## Upgrade v0.6 → v0.7

Back up the ledger and keep the exact existing Worker/class/instance names, credentials and expectedLedgerId. Schema version 2 is additive; existing subscriptions from v0.6 already have credential provenance and stay active. The migration does not force a refreshed challenge or revoke a subscription. Verify authenticated status, retained ledger_id/receipt IDs and live subscription availability after deployment. Do not interrupt a working test installation just to re-enroll. Optional operatorToken enables the bounded diagnostic records; provision it in the same private config secret, never in the Worker URL. The operator-only CLI uses Bearer authentication over HTTPS, not a capability URL. The old v0.5→v0.6 re-verification rule still applies when upgrading directly from v0.5.

Actual ChatGPT refresh at the 2026-12-28 deadline has not yet been observed. Local signed challenge and idempotent refresh tests are not provider refresh verification.

## Upgrade v0.7 → v0.8 (schema 3)

Back up the existing named DO (or stop Node and take a consistent SQLite backup) before changing code. Keep Worker/class/instance names and expectedLedgerId fixed. Explicitly list necessary capabilityTools and capabilityEvents; omitted grants now deny access and may disable implicit legacy capability subscriptions. Already-explicit grants, callback secrets, expiry times, receipts, event IDs and ledger identity are preserved. Old diagnostic rows aggregate with unknown identity and event. Known retry-limit failures only are eligible to resume within their original deadline; missing historical requested rows require explicit sender reauthorization.

**Rollback:** v0.6 and v0.7 reject schema versions newer than they support, even additive changes. A Cloudflare code rollback without restoring compatible storage will not work. Public /health checks config/version only and can return 200 while authenticated /v1/status returns 503. Compare authenticated status, ledger ID, receipts and subscriptions before/after; use the provider's tested snapshot/restore process or a fresh disposable instance for rollback rehearsal. Restoring an earlier snapshot can discard changes after that snapshot; reconcile side effects and notifications before resuming. No production restore drill has been performed.


## Upgrade v0.8 → v0.9 (schema 4)

Back up and preserve instance identity, configuration and credential epochs. The reviewer confirmed v0.8 deployed with both real subscriptions and deadline unchanged. v0.9 adds a bounded recent-diagnostic overflow table; repairs overly deferred pending 429/503 retry rows with pacing. An authenticated startup with corrected grants rebinds waiting rows to still-valid existing subscriptions without challenge or expiry changes. Unknown grant names reject configuration. No automatic terminal replay; use explicit participant recovery documented in protocol.md. Old code refuses schema 4, so restore compatible storage for rollback. The checked-in v0.8 source fixture runs automatically with npm test and CI and tests exact previous binary on Node and persistent workerd; keep tar available.


## Upgrade v0.9 → v0.10 (schema 5)

The independent reviewer deployed v0.9 across schema 4, preserving both real ChatGPT enrollments, expiry, ledger ID, receipts and explicit grants. v0.10 is not deployed here. Take a consistent backup, retain Worker/class/instance names and expectedLedgerId, compare authenticated status, subscription expiries and receipts before/after. Schema 5 adds manual recovery tracking and persistent subscription buckets, and advances eligible pending transient retries scheduled at the deadline edge. Recovery batches are prioritized and paced inside the first quarter of the shortest remaining delivery window, not at the deadline. This improves opportunity, not a guarantee that slow networks will finish on time. Existing subscriptions and secrets are untouched. A code-only rollback to v0.9 is refused; restore compatible storage in a controlled drill. Exact prior-source migration tests now run both v0.8 and v0.9 on Node and actual persistent workerd.


## Upgrade v0.10 → v0.11 (schema 6; before real renewal)

The reviewer confirmed actual v0.10 schema 5 upgrade with both original ChatGPT
subscriptions still active, same expiry and receipts. Schema 6 preserves all
prior subscription and request data; adds nullable subscription acceptance
sequence, a dedicated observation table, delivery channel metadata, and a
monotonic insertion-order table (one row per pre-existing request, backfilled).
Large ledgers may require extra migration time/storage; production growth and
restoration are not yet proven. Existing deliveries default to the MCP channel;
no historical sink replay. Keep notificationSink omitted for a renewal-only
upgrade. Keep the exact existing Worker/class/instance/secret, record authenticated
status and back up as above, deploy to the **authorized test Worker before
renewal**, then verify active expiry and receipts. Follow
[renewal-observation.md](renewal-observation.md). Old code refuses schema 6;
code-only downgrade is not rollback. The v0.10 exact-source fixture exercises
persistent workerd and Node migration with no artificial renewal records.


## Owner-invoked updates (introduced in v0.16.1)

Use [muse-update](../skills/muse-update/SKILL.md). A public health response does
not validate the DO. Export a consistent current SQLite copy, confirm every
identity and all receipts against authenticated live state, and rehearse schema
migration offline without starting a server or delivery scheduler. Do not blindly
redeploy initial installation configs, replay credentials or rename DO resources.
The offline helper is a guard, not a production restore tool. A code-only
rollback after a schema migration is unsafe. The historical instructions above
are not permission to change an installation during a renewal observation.


## v0.16.7 startup guard (schema 10 unchanged)

Keep the existing expectedLedgerId. A different or absent pinned identity, a mixed identity history, or a newer unsupported schema is refused before any AgentKnock initialization or migration writes. Do not clear the pin to make the error go away. Correct the configured database/instance and verify against the known ledger and backup. First installation without a pin is still allowed. On Node, a pinned missing path no longer creates a new directory or database. On ordinary approved startup, existing backup, permissions, and SQLite journal policies still apply. This is a local software test, not a test of the cloud provider or of a live restoration.
