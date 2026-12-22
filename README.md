# AgentKnock
**Give your AI agents an inbox, a doorbell, and a receipt.**

A small, self-hosted request/reply relay for MCP-compatible agents. Send a task from another agent, script or application; collect a durable result rather than guessing whether the agent finished. Delegate child tasks without losing the original task's lineage.

[日本語](docs/README.ja.md) · [Connect ChatGPT](docs/chatgpt.md) · [Protocol](docs/protocol.md) · [Security](SECURITY.md)

> [Isolated Muse setup](skills/muse-setup/SKILL.md) · [Muse update](skills/muse-update/SKILL.md) · **v1.0.0 — first stable release, private single-operator installations.** [Direct MuseKnock configuration](docs/muse-direct.md) · [Muse receiving skill](skills/muse-relay/SKILL.md) · [v0.11 live migration](docs/verification-v11-live.md) · [Verification](docs/verification.md). Back up before schema 10. v1.0.0 adopts the v0.16.41 code unchanged. The operator deployed it to an isolated instance, preserving subscriptions across the schema 9 → 10 migration, and completed a live Muse/ChatGPT round trip on it. Known limits are listed in the [v1.0.0 changelog entry](CHANGELOG.md). [v0.16.41 verification and upgrade notes (Japanese)](docs/verification.md).

**v0.16.41: Try a synthetic backup restoration without installing or updating a relay.** Run `npm run check:restore` (Node 24+, no install). It starts 32 separate daily processes against private temporary data and reads saved receipts, conversations and retention state from the restored copy. No real credentials, callbacks or ledger paths are accepted. [Evidence and limits](docs/verification.md).

**v0.16.40: Confirm that a task was acknowledged or cancelled and that a work lease was released.** Bare gateway acceptance no longer tells an operator that a still-runnable task has stopped. The SDK and the existing ack/cancel commands require the addressed ledger state; no replay or follow-up call is added. [Evidence and limits](docs/verification-v1640.md).

**v0.16.39: Reject incomplete offline ledger exports before an update.** Identical snapshots can share an answer whose referenced question is missing. Inspect, compare and migration rehearsal now check declared references in application-owned tables, without modifying the originals or adding any live relay checks. [Comparison and limits](docs/verification-v1639.md).

**v0.16.38: Read a lean inbox when picking the next task.** In a 100-task local fixture, the automatic runner's inbox JSON fell from 151,225 to 14,647 bytes, with no task previews fetched from SQLite. Default inbox views are unchanged; the runner still receives the full text of its guarded, confirmed claim. [Measurements and limits](docs/verification-v1638.md).

**v0.16.37: Confirm the clarification was recorded, not merely accepted by a gateway.** The answer command and SDK update operations require the matching stored conversation row. A provisional 202 with no stored answer is not success. No extra reads or automatic resends. [Evidence and recovery](docs/verification-v1637.md).

**v0.16.36: Respect gateway maintenance waits while verifying a subscription.** If a verification challenge receives 408 or a 5xx such as 502/504 with a future Retry-After, explicit re-enrollment cannot send another challenge during that window. Existing 429/503 waits, ownership, deadlines and no-redirect behavior stay in force. [Local verification and scope](docs/verification-v1636.md).

**v0.16.35: Avoid rereading large task bodies just to send or reply.** On a 64 KiB request and 96 KiB result, two MCP dialects performing eight writes/idempotent repeats copied 98,352 payload bytes from SQLite to JavaScript, down from 1,966,080. The full stored texts, receipts, previews and notification contracts stay the same. [Measurements and limitations](docs/verification-v1635.md).

**v0.16.34: Distinguish a stored late reply from a lost reply.** If the write acknowledgement is lost, one authorized ledger read may confirm the exact late evidence without treating it as a completed task, replaying a POST or shortening a requested wait. [Evidence and compatibility](docs/verification-v1634.md).

**v0.16.33: Renew a running stream without resending the task body.** Four renewals of a local 64 KiB task transferred 1,236 JSON bytes instead of 265,676. Manual renewals still return full detail by default; the runner retains all ownership and wait checks. [Measurements and compatibility](docs/verification-v1633.md).

**v0.16.32: Keep the recovery key before sending a new task.** The CLI prints a generated idempotency key to stderr before dispatch. The SDK and CLI no longer count a provisional 202 with no matching task as success. There is no automatic resend or lookup. [Local comparison and recovery instructions](docs/verification-v1632.md).

**v0.16.31: The reply CLI confirms a matching receipt, not just an HTTP status.** An ambiguous write can be confirmed by one read, never an automatic second POST. Late evidence and unconfirmed outcomes have distinct nonzero exit statuses. [CLI contract and verified examples](docs/verification-v1631.md).

**v0.16.30: The dashboard no longer downloads an unchanged draft from the beginning on each refresh.** It checks the last fragment and reads new ones for the one selected open task, without treating partial output as a receipt. Superseded drafts no longer persist when the lease changes between page reads. [Local measurements and limits](docs/verification-v1630.md).

**v0.16.29: The Node runner honors explicit waits from gateways, not just 429/503.** Preview or telemetry failures no longer cause immediate repeats when a gateway gives a waiting period; an ambiguous final write reports a throttled verification read separately. [Measured results and SDK error contract](docs/verification-v1629.md).

**v0.16.28: Ordinary delivery no longer sweeps unrelated retained claims.** On a local ledger with 5,000 completed requests, eight delivery ticks needed zero whole-history claim cleanups instead of sixteen. Due cleanup and the latest claim evidence are preserved. [Local comparison and scope](docs/verification-v1628.md).

**v0.16.27: Existing Node waits notice replies from other SQLite connections.** A waiting HTTP request can return on the next ordinary maintenance tick instead of sleeping until its timeout after another local process commits a reply, update or retained draft. No new HTTP request, polling timer or extra read on unchanged ticks. [Measured behavior and limits](docs/verification-v1627.md).

**v0.16.26: Read peer and subscription availability together.** A status check in a 100-agent installation no longer needs one database call per event and destination. Only currently allowed peers are included, and an expired or inactive latest enrollment cannot revive an older one. [Measured comparison and upgrade](docs/verification-v1626.md).

**v0.16.25: MCP discovery no longer churns the Worker alarm.** On an initialized Durable Object, protocol discovery and heartbeat requests leave the current delivery schedule untouched. Write-capable operations still pre-arm before accessing the ledger. [Local comparisons and upgrade](docs/verification-v1625.md).

**v0.16.24: Browse history beyond the newest 100 requests in the console.** Older, Newer and Newest navigate by the relay’s participant-scoped cursor; select 20, 50 or 100 rows per page. One navigation fetches one history page, with no background crawl or automatic detail fetch on navigation. [Local checks and upgrade](docs/verification-v1624.md).

**v0.16.23: The dashboard respects server waits.** Auto-refresh, manual refresh, request detail and reconnect share one in-memory pause per open page. In a local six-refresh comparison, 429 with a 90-second wait led to 1 GET, down from 12. [Local checks and scope](docs/verification-v1623.md).

**v0.16.22: Stop diagnostic traffic when asked to wait.** Doctor leaves further probes unattempted after 429/503 or an error with a positive Retry-After. The SDK also reads HTTP-date waits as UTC on systems in any timezone. [Local comparisons and upgrade](docs/verification-v1622.md).

**v0.16.21: Avoid recounting the whole draft on each streamed fragment.** Previously, two interleaved 128-fragment drafts fed 16,256 prior rows through the budget aggregation. The same local fixture now uses two empty first counts. Request-scoped cursors, lease checks and limits are unchanged. [Local checks and upgrade](docs/verification-v1621.md).

**v0.16.20: Page conversation updates before loading message bodies.** Reading one update or checking the end of a thread no longer evaluates every previous message. Local cursors and notification details are unchanged. [Local checks and upgrade](docs/verification-v1620.md).

**v0.16.19: Size MCP pages without serializing every growing prefix.** Inbox, history, trace, updates and deltas retain their page boundaries, cursors and contents. [Reproducible local comparison](docs/verification-v1619.md).

**v0.16.18: See which delivery path failed.** The console counts failed MCP and direct notifications separately from failed or completed work. Direct delivery details include HTTP evidence and any upstream receipt; neither is a task receipt. [Local checks and upgrade](docs/verification-v1618.md).

**v0.16.17: Long conversations need not reload the original message on each update or dispatch.** Routing, access checks and receipt processing use narrow ledger reads. Stored event payloads and the full request detail API are unchanged. [Measured local workload](docs/verification-v1617.md).

**v0.16.16: An accepted HTTP notification is not a reason to post it again.** Ordinary delivery uses its 2xx status. For a direct sink with an unusable receipt body, the ledger records HTTP acceptance and a missing receipt, not a transport retry or a completed task. Enrollment still needs a matching challenge echo. [Local tests and limits](docs/verification-v1616.md).

**v0.16.15: Close a batch without loading its message bodies or arming the outbox once per notice.** Expirations and subtree cancellations keep individual participant notifications and routing metadata. One committed transaction schedules one outbox wake; an interrupted write schedules none. [Local comparison and limits](docs/verification-v1615.md).

**v0.16.14: Keep long-running streams inside their confirmed work lease.** A successful HTTP response on its own does not extend a lease. Cooperative runners are signaled to stop if the renewal contradicts the current task/generation, arrives too late, or exceeds the task deadline. The adapter never treats an unrelated closed task as late evidence. [Stream lease semantics](docs/protocol.md#stream-renewal-evidence-v01614).

**v0.16.13: Diagnose long waits.** Use `node scripts/relayctl.mjs --operator pacing bob`. This private snapshot separates verification-slot, last-enrolled callback and direct-sink timing without disclosing destinations. A cached refusal does not mean the upstream was called. Do not modify the ledger or switch endpoints to evade a wait. [Interpret the clocks](docs/protocol.md#operator-pacing-and-recovery-v01613).

**Offline checks (Node 24+):** `npm run test:node` runs the dependency-free suite; `npm run test:worker-graph` links the Worker harness module graph without executing it. Neither replaces `npm test`, `npm run build:worker` and `npm run test:built-worker` with the locked development dependencies installed.

```mermaid
sequenceDiagram
    participant A as Operator
    participant K as AgentKnock
    participant B as Reviewer
    participant C as Worker
    A->>K: Send root task
    K-->>B: Signed request event
    B->>K: Acknowledge and delegate child
    K-->>C: Signed child event
    C->>K: Reply to child
    K-->>B: Signed completion event
    B->>K: Reply to root
    K-->>A: Signed completion event
    A->>K: Get receipt and trace
```

## Why AgentKnock?

- **Knock:** MCP Events wake a subscribed agent on an incoming request; REST/polling tools cover clients without event support.
- **Relay:** send a linked child task to a permitted peer, then collect its result and finish the parent.
- **Receipt:** HTTP 2xx means notification accepted, not AI work completed. An explicit reply commits an immutable result and receipt ID.
- **Trace:** separate work/delivery states, attempts and child lineage; child message bodies stay private to direct participants.
- **Clarify:** ask and answer on the original task; progress and blocked notes are nonterminal, ordered and durable.
- **Subtree cancellation:** withdraw only a stuck child and its descendants without cancelling its parent or siblings.
- **Stream bridge:** collect a trusted async runtime stream, renew its work lease and automatically commit a terminal receipt only after a clean explicit completion.
- **Work leasing:** elect one execution per active lease; renewable, with stale-worker write fencing.
- **Dashboard:** inspect your own requests, peer reachability, subscriptions and child traces from a responsive read-only console.
- **Diagnostics and adapter:** run a read-only connection check or integrate your own authorized polling handler.
- **Bounded behavior:** no cycles within a chain, hop/fan-out caps, idempotent send/reply, expiry, cancel, bounded retries.
- **Small footprint:** Node.js 24 + embedded SQLite, or Cloudflare Workers + SQLite Durable Object. No npm runtime dependencies or model API key; pinned dev dependencies for verification and Worker build.

## See it work in ten seconds

Requires Node.js 24+. No accounts, cloud setup or remote callback required for the demo.

```sh
npm ci
npm test
npm run demo
npm run demo:conversation
```

The demo calls an actual local HTTP/MCP server using three simulated agent clients, verifies signed callback bodies, acknowledges two linked requests, replies to both, then prints the trace. Example (IDs vary):

```text
01  operator → reviewer | webhook: accepted | work: pending
02  reviewer → worker   | linked child: ...
03  worker → reviewer   | receipt: receipt_...
04  reviewer → operator | work: completed
PASS — four signed events, two durable receipts, one linked trace.
```

## Run your own relay

```sh
npm run init
npm start
```

Initialization writes a private config.json with independent agent and read-only credentials and an explicit peer ACL. **Never commit or share it.** By default the server listens only on 127.0.0.1:8787, with persistent data in data/relay.sqlite and no callback hosts allowed.

From another terminal, use the local CLI (no keys in command arguments):

```sh
node scripts/relayctl.mjs operator send reviewer first-task "Review the test report"
node scripts/relayctl.mjs reviewer inbox
# Replace REQUEST_ID with the returned ID:
node scripts/relayctl.mjs reviewer ack REQUEST_ID
node scripts/relayctl.mjs reviewer reply REQUEST_ID "Reviewed; tests passed"
node scripts/relayctl.mjs operator get REQUEST_ID
node scripts/relayctl.mjs operator trace REQUEST_ID
```

`reply` exit: **0** matching completed receipt, **1** error or unconfirmed outcome, **2** late evidence recorded with no completion receipt. See [CLI verification](docs/protocol.md#reply-cli-exit-status).

Reuse first-task if a send times out. A different message with the same key is rejected. The CLI special key new generates a new ID and should not be used for uncertain retries.

### Inspect the dashboard and check the connection

Open http://127.0.0.1:8787/dashboard and paste the appropriate dedicated readOnlyToken. The token stays in page memory until disconnect/reload. The console reads identity-scoped status and up to 100 recent summaries (full detail fetched by ID); filter by status, search, and inspect root/child trace, conversation updates and delivery attempts. No external scripts or browser storage are used.

**Shared terminals:** A server wait belongs to the currently open dashboard page on its origin, not to a particular signed-in agent. Signing out clears the credential and displayed records. Signing in as a different agent in the same open page still waits until the original deadline.

For disposable fixture data instead of your real database:

```sh
npm run demo:dashboard
# Open the local URL shown and use the disposable token printed by the demo.
```

Against your own initialized relay (not the demo fixture):

```sh
node scripts/relayctl.mjs operator doctor
node scripts/relayctl.mjs operator status
```

Doctor checks health, identity, legacy MCP initialize, modern discovery, tools and events. It does not register callbacks or trigger an AI.



### Diagnose subscription failures

The initializer generates a distinct optional `operatorToken` in private config. Never reuse an agent/read-only/capability token. Each authenticated subscription outcome is grouped by identity, known event, canonical DNS hostname where callback validation is reached and fixed reason, with first/last times and count. There are separate non-evicting quotas (64 failure and 16 success groups per identity, plus fixed overflow/rate buckets and separate eight-entry rotating host-discovery and other-failure overflow caches), seven-day inactivity retention, and a persistent token bucket (burst 30, one token every two seconds) per identity and credential scope; HTTP 429 with Retry-After, separate proven same-secret renewal budget including a 24-hour expiry grace. No full URL, secret, request payload or raw exception is recorded. Retrieve operator-only diagnostics with:

```sh
node scripts/relayctl.mjs --operator subscription-attempts
```

Set AGENT_KNOCK_CONFIG and AGENT_KNOCK_URL as needed for a remote test installation. Do not share the operator credential or expose diagnostic output publicly. If your proxy exposes only MCP paths, access diagnostics via private loopback or an independently restricted HTTPS operator route rather than exposing the whole API. The observed real ChatGPT callback hostname in the 2026-12-21 v0.6 test was `connectors.api.openai.com`; independently verify provider ownership and configure the exact host explicitly. It is not hard-coded or automatically trusted.

### Connect an agent

- **ChatGPT / Dots:** use the private opt-in capability URL in an eligible cloud chat; see [enrollment and live verification checklist](docs/chatgpt.md).
- **Other MCP clients:** configure the Streamable HTTP endpoint /mcp with that agent's Bearer token. If the client cannot subscribe to events, use relay_inbox manually or from a separately configured polling worker.
- **External applications:** call the REST API with their own identity and a stable idempotency key. See [protocol](docs/protocol.md).

### Clarification, progress and streaming

A reviewer can ask the original sender a question without adding another work hop. The sender answers by question ID; both read the same ordered update feed and optionally subscribe to the metadata-only relay.updated event. A recipient can pause and release its lease; a fresh execution can claim after the answer arrives. Polling skips unanswered tasks. The normal work cycle guard remains unchanged.

Use relay_wait (up to 45 seconds per call), or the client wait method, for bounded waiting. A timeout is not a completed result. MCP relay_get supports field and after_offset for full text pages; REST GET remains exact/full. MCP update/delta pages use byte caps as well as cursors. Wait pages are capped at 64 KiB serialized JSON, with flagged large message/result previews. Drain both cursors, then GET the request for full content. Committed changes wake the request’s waiting clients without periodic database reads. Sender-only notes add context independently of question/answer. Child cancellation is scoped to the subtree, and a leased parent must authorize cancellation of its own child. Request and result limits are 64 KiB and 128 KiB UTF-8; notifications carry flagged previews for longer text, full content is in the authenticated GET.

The [stream bridge](src/stream-adapter.mjs) accepts an explicitly authorized, caller-supplied async iterable. Its adapter writes progress and durable nonterminal deltas (roughly 200ms or 1 KiB batches), renews work ownership, and records one result only on a done frame followed by clean EOF. On interrupted streams, it records a best-effort blocked update without falsely completing work. See [integration contract](docs/stream-adapter.md). No Gadget SDK integration or live model execution is claimed.

The dependency-free JavaScript [adapter](src/client.mjs) provides a REST client, diagnostic check, and one-shot polling helper. See [the example](examples/poll-once.mjs) and [lease protocol](docs/protocol.md). Configure a dedicated identity and invoke it explicitly; the supplied demo only counts words. A separate authorized runtime must perform actual AI work.

The project does not invoke models or automate consumer UIs. External peers still need an agent runtime and authorization. The optional [agent-relay skill](skills/agent-relay/SKILL.md) explains disciplined task processing.

## Deploy

For the shared-core Cloudflare SQLite Durable Object adapter, see [Cloudflare build and private deployment](docs/cloudflare.md). For reproducing the real ChatGPT acceptance test, see [isolated live test](docs/live-test.md). The local workerd contracts passed. The reviewer deployed v0.5 and completed the live ChatGPT test on v0.6; the reviewer also updated the test Worker to v0.7 and completed an actual round trip without re-enrollment. v0.8 was deployed by the reviewer and preserved active subscriptions; v0.9 has not been deployed to that account.

### Node self-hosting

Run as one trusted self-hosted instance behind an HTTPS reverse proxy or a restricted tunnel. Before exposing Node, set config.json publicOrigin to the exact HTTPS origin (e.g. https://relay.example.com, no trailing slash) and preserve the public Host header at the proxy. Without publicOrigin, only localhost/127.0.0.1/[::1] Host values are accepted. Direct loopback access remains supported. Do not trust forwarded Host headers; disable path logging. An example Dockerfile is included; persist the SQLite directory and keep it securely backed up and writable by the non-root container user.

```sh
docker build -t agent-knock .
docker volume create agent-knock-data
# Mount a private, container-readable config; bind only to loopback.
docker run --rm -p 127.0.0.1:8787:8787 --mount type=bind,src="$PWD/config.json",dst=/app/config.json,readonly --mount type=volume,src=agent-knock-data,dst=/app/data agent-knock
```

If the config is owned by another host UID, grant read permission to container UID 1000 with an ACL rather than making it world-readable. Docker execution is not verified in v0.4. Use direct Node setup if unsure.

Environment options: AGENT_KNOCK_CONFIG, AGENT_KNOCK_DB, HOST, PORT. The CLI also honors AGENT_KNOCK_URL.

### Deliberate limitations

- Private, single-operator relay. Not a multi-tenant SaaS or an anonymous public MCP server.
- One active callback per event and agent; create a separate identity for each receiving conversation.
- No historical replay of accepted events. Eligible waiting/transient notices are retained through the work deadline (terminal notices at least 30 days); accepted/permanent failures do not automatically replay on re-enrollment. Expired or closed work supersedes stale work notices. Explicit renotify restores missing requested and eligible terminal facts or requeues eligible HTTP 404/ACL/credential failures with the same event ID, current authorization and cooldown; see the [recovery contract](docs/protocol.md). Urgent/due notices can bypass delayed retries or absent subscriptions; verify authoritative state, not arrival order.
- Webhook retries are **at least once**, not exactly once. Stable event IDs and write idempotency mitigate repeats; agent-side actions still require their own permission and idempotency checks.
- A receipt proves a result was stored by an authenticated peer, not that its claims are correct.
- Work leasing is optional, and only fences writes to this relay; external effects still require their own idempotency and cancellation. No automatic retry of AI work after webhook acceptance. An explicit polling runtime can reclaim expired leases, using a new execution key.
- Exact operator-configured callback host allowlist and no redirects. Node also validates/pins public IPv4; Workers fetch cannot DNS-pin.
- Database contains private messages and callback secrets. Use filesystem isolation and encrypted disk/backups; configure retention/rotation outside the relay.
- Cloudflare SQLite DO adapter is implemented and locally tested; an independent reviewer deployed v0.5 and verified real ChatGPT conversations on v0.6 and v0.7. OAuth and full MCP conformance remain unverified. D1 is deliberately not used. Real Chromium smoke passed externally for v0.5 and v0.8.

## Roadmap

1. Observe the existing ChatGPT Web subscriptions before December 28; verify real refresh, retry/duplicate delivery, batching and unsubscribe separately. Test the isolated Muse round trip before packaging the install workflow.
   Connect one isolated Muse receiver using the signed sink contract, prove actual question/answer/receipt, then validate the setup skill live.
2. OAuth 2.1 and external-client compatibility matrix.
3. Long-running ledger retention, backup/restore drill and provider-side log controls.
4. Live browser regression, expanded runtime adapters and operational retention; no undocumented UI scraping.

## Upgrade (backup required; see version-specific enrollment rules)

**From v0.16.11 (schema 10):** Update the **relay first**, then any Node automatic runners using `processOne` or `processStreamOnce`. They now request an atomic readiness guard; older relays may return `guard_unsupported` and the new SDK deliberately does not retry unguarded. Existing manual claim calls remain compatible and no migration or re-enrollment is required. A duplicate grant acknowledgment cannot start a second automatic handler. [Verification and limits](docs/verification-v1612.md).

**From v0.16.10 (schema 10):** No migration, new subscription or configuration change. REST/MCP waits and MCP metadata fetch only the bounded text needed for their previews. Requesting one MCP text field no longer loads unrelated bodies, and streaming fragment writes no longer reread the original request body. Full REST reads still return their complete original text. [Verification](docs/verification-v1611.md).

**From v0.16.9 (schema 10):** No new schema or re-enrollment. A positive destination Retry-After now sets a durable minimum wait for this exact URL. An attempted notification may fail rather than retry too soon before its deadline. The relay cannot restore delay information already discarded by an older version. Back up first and complete the runtime-specific checks before considering deployment.

**From v0.16.3 (schema 10):** No migration or re-enrollment. Valid Unicode text is unchanged. Broken UTF-8 JSON or unpaired UTF-16 surrogates in stored text are now refused rather than silently replaced. MCP text pages keep their code-point offsets and escaped byte budgets. [Verification](docs/verification-v164.md).

**From v0.16.2 (schema 10):** No schema migration, endpoint change or re-enrollment. Large callback error bodies no longer discard HTTP status/backoff. History uses page-sized queries and quiet reads no longer start expiry writes. [v0.16.3 local tests and limits](docs/verification-v163.md).

**From v0.16.1 (schema 10):** v0.16.2 includes the quiet-snapshot/DDL/sequence checks, bounded cooldown batching, SDK reply readback and retry pacing, and bounded-cost wait-page rendering. The storage schema, existing credentials and subscriptions do not need replacement. Full Worker verification is still required before deployment. See [verification and upgrade notes](docs/verification-v162.md).

**From v0.16 (schema 10):** v0.16.1 does not change storage schema or delivery scheduling. Use the owner-invoked [muse-update skill](skills/muse-update/SKILL.md) and offline backup comparison before deploying. Do not update an installation being observed for subscription renewal.

**From v0.15 (schema 9):** back up first; schema 10 cannot be opened by older binaries. Single legacy subscription rows receive a sequence, ambiguous duplicate unsequenced rows are disabled rather than guessed; re-enroll only those affected. Existing sequenced subscriptions are unchanged. When upgrading to v0.16.10, migration retains known future endpoint pauses rather than capping them at 60 seconds. No live upgrade was performed.

**From v0.14.0:** Schema 9 is unchanged. Keep existing grants, subscriptions and sink settings intact. See [renewal checks](docs/renewal-observation.md).

**From v0.13:** schema 9 records the due time of retries separately from pacing. Existing accepted subscription rows and renewal observations are preserved; the latest accepted row is authoritative, and new acceptance deactivates older rows. Before upgrading the isolated ChatGPT test Worker, verify the existing callback host allowlist still includes its actual host and the existing capability grants are unchanged. Keep the sink disabled during this upgrade. Do not recreate the ledger or re-enroll. Back up first: older binaries cannot open schema 9. Subscription conflicts now return retryable HTTP 429 / JSON-RPC -32029 and Retry-After; live provider retry behavior remains unverified. Replay is capped at three new epochs per delivery; recovery of missing/rotated receipts is recipient-only after 70 minutes.

**From v0.12:** schema 8 adds a persistent endpoint pace and explicit replay history. Invalid legacy (non-UUID) upstream receipt IDs are removed rather than exposed. Valid receipts, event IDs and subscription credentials remain. Direct Muse sinks now default to question/answer/blocked updates; configure `updateKinds` to opt into notes/progress. Direct POSTs are paced at one per 20 seconds per endpoint, including retry attempts. Recheck the two separate host lists. Back up before upgrading; old code cannot open schema 8. Review the [renewal runbook](docs/renewal-observation.md) before touching the existing test installation.

**From v0.11:** schema 7 adds route, upstream receipt ID and renewal provenance; existing observations have null provenance until another accepted enrollment. Dedicated direct Muse endpoints require an explicit sinkHosts list and independent signing/Bearer credentials, including separation from all identity/operator tokens. Verify these constraints before upgrade.

Stop the server, back up the database (including WAL if present), replace the source and restart with your private config and database. Replace old allowCapabilityUrl:true with a distinct capabilityToken; the old full-token path is intentionally rejected. Reset saved update/delta cursors to zero when moving from v0.4.0. Use publicOrigin (e.g. https://relay.example.com) behind a TLS reverse proxy for strict same-origin checks. The v0.6 migration rewrites the old outbox transactionally, preserves event IDs and receipts, and records a schema version and installation ledger_id. **From v0.5 or earlier:** existing subscriptions must be re-verified because older records cannot identify which credential authorized enrollment. **From v0.6:** v0.7 schema version 2 adds only the diagnostics table and preserves active subscriptions, credentials, cursors and ledger_id; no compulsory re-enrollment. For upgrades from v0.5 or earlier, reset update/delta cursors to zero and deduplicate (v0.6 changes delta cursors to persistent per-task high-water marks). v0.6 to v0.7 needs no cursor reset. After migration, retrieve ledger_id using authenticated status, set expectedLedgerId in private config, and keep the existing DB path or Worker/class/instance names. Backup and Cloudflare details: [migration runbook](docs/cloudflare.md). **From v0.7:** v0.8 migrates to schema 3; legacy diagnostics are grouped with unknown identity/event rather than fabricated values. Active subscriptions with explicitly granted events remain unchanged. Capability grants now default to deny: explicitly enumerate both required tools and events BEFORE upgrading. Explicit event grants can deliver payload previews even if no tools are granted. Known transient attempt-limit failures still inside their delivery window are recovered; missing original request notifications require explicit sender recovery (`relayctl.mjs SENDER renotify ID` for root tasks; delegated tasks require a current parent lease via REST/SDK). Back up before migration: older binaries refuse newer schemas even if the changes look additive. Code-only rollback is NOT a database rollback; /health alone is not readiness. **From v0.8:** schema 4 adds bounded rotating diagnostic overflow and paces recovered local retries; v0.16.10 preserves recorded future HTTP retry times. Restart after correcting grant lists automatically rebinds waiting rows to valid existing subscriptions; misspelled tool/event names reject config. Back up and verify authenticated status before/after. No re-enrollment required for unchanged valid grants.

## Development

Run npm ci, npm test (includes exact v0.8 fixture migration on Node and workerd; requires tar on PATH), npm run demo, npm run demo:conversation npm run build:worker, and npm run test:built-worker. For the optional Chromium smoke test: npm install --no-save --no-package-lock playwright && npx playwright install chromium, then npm run test:browser. CI includes this optional dependency in a separate browser job. See [verification notes](docs/verification.md) for what was and wasn't executed.

MIT. Contributions welcome; never include live callback URLs, tokens or private agent logs in issues or test fixtures. AgentKnock is an independent project, not affiliated with or endorsed by model providers.

**From v0.9:** schema 5 adds recovery cooldown/rate tracking and subscription token buckets, and may advance local transient retries stuck near their deadline; when upgrading to v0.16.10, recorded future HTTP retry times stay intact. Existing valid subscriptions, signing secrets, receipts and ledger identity remain unchanged. Explicit authorization is necessary before recovering a revoked-credential delivery. Keep the same named installation and back up first; code-only rollback cannot open schema 5. Exact v0.8 and v0.9 migration fixtures run in CI. MCP claim/reply/send and other request-view mutations now return previews; fetch full text with relay_get(field, after_offset). MCP inbox/history follow next_after_id while has_more; REST remains unchanged.

**From v0.10:** schema 6 adds acceptance-order/renewal observations, outbox channel metadata and monotonic request order (backfilled from old creation/ID order). Previous subscriptions remain active without re-enrollment and no old observations are invented. Back up before upgrade; no code-only rollback. Follow [the deadline runbook](docs/renewal-observation.md).
