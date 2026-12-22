# v1.0.0 — First stable release (adopts the v0.16.41 code unchanged)

- v1.0.0 adopts the v0.16.41 source code unchanged as the first stable release. No server, schema or protocol changes; the ledger schema remains 10.
- Field evidence on the operator's isolated instance: the code was deployed through the schema 9 → 10 migration with both existing subscriptions preserved (still active, expiry unchanged) and the ledger contents matching the pre-update snapshot; a live ChatGPT round trip then completed end to end on v0.16.41 (claim, question, answer, terminal receipt and the upstream sink receipt all recorded in the ledger).
- Known limits, stated plainly: (1) a live subscription renewal has not yet been observed — renewals are scheduled for observation on 2026-12-28 and 2026-12-29; (2) restoration from a real provider (Cloudflare Durable Objects) export has not been performed — the restoration drill added in v0.16.41 covers synthetic data only; (3) accumulation behaviour over long-running operation is unverified.
- AgentKnock is a private, single-operator installation. It is not a hosted or multi-tenant service.

# v0.16.41 — Rehearse restoration with isolated synthetic data

- New opt-in, offline Node drill proves saved task outcomes after repeated process restarts, expiry, backup and restoration. Repair rolling links in operator guides and release notes so previous versions point to the evidence for that release. No server or schema change. [Verification](docs/verification.md).

# v0.16.40 — Require ledger evidence for acknowledgement, cancellation and release

- Confirm the exact task and transition before reporting SDK/CLI success. Preserve duplicate state, generation and independent completed descendants. For migrated root cancellations outside the first trace page, supply narrowly scoped confirmation without changing pagination. [Verification and scope](docs/verification-v1640.md).

# v0.16.39 — Reject broken application references in offline update exports

- Validate declared foreign keys in application-owned child tables on every immutable input before inspection, comparison or rehearsal. Identical invalid copies no longer pass. Runtime, schema and external communication are unchanged. [Local verification](docs/verification-v1639.md).

# v0.16.38 — Avoid fetching inbox previews for automated task selection

- Share the ordinary inbox’s visibility, bounds, ordering and readiness data, with an opt-in small REST projection for the runner. The guarded claim still returns a full request; normal lists and MCP are unchanged. [Measurements and regression scope](docs/verification-v1638.md).

# v0.16.37 — Require the matching stored conversation row for SDK updates and CLI answers

- A provisional or mismatched successful response no longer confirms an answer, question, progress update, blocked report or note. Preserve successful rows, manual idempotent recovery and upstream waiting, without any extra calls. [Comparison and limitations](docs/verification-v1637.md).

# v0.16.36 — Honor explicit gateway waits during event enrollment

- Enrollment now records an explicit future Retry-After from a verification challenge on HTTP 408 or any 5xx, in addition to its existing 429 handling. Reuse the same bounded slot and known URL gates without accepting the failed challenge, extending an existing grant or introducing a retry. [Evidence and limits](docs/verification-v1636.md).

# v0.16.35 — Bound request/result copies on send, reply and cancellation

- Use existing MCP preview-size projections for writes, reuse already-bound event fields, read only lineage metadata during delegation and compare full stored bytes for duplicate results inside SQLite. Full REST, deduplication and notification semantics remain compatible. [Measurements and regression scope](docs/verification-v1635.md).

# v0.16.34 — Reconcile a lost late-reply acknowledgement without claiming completion

- The existing one-read reply reconciliation can now identify a matching immutable late record on a closed task. Preserve CLI exit 2, no receipt, request attribution unknown, and no new network requests or retries. [Criteria and compatibility](docs/verification-v1634.md).

# v0.16.33 — Renew an active stream without repeatedly transferring the full task

- Opt-in receipt of lease metadata for REST renewal, shared by the automatic stream heartbeat. All existing ownership, expiry and generation checks remain in force. Bound text reads for MCP lease lifecycle previews; ordinary REST still returns full detail. [Measurements, wire format and compatibility](docs/verification-v1633.md).

# v0.16.32 — Recover a send without creating a second logical task

- Send/send-route now preserve a locally generated key before the one POST, and verify the returned request matches the caller’s routing and content. Manual recovery can reuse that key. The SDK shares the checks; no extra calls, automatic resend, schema or server changes. [Evidence and compatibility](docs/verification-v1632.md).

# v0.16.31 — Require completed ledger evidence for a successful CLI reply

- Share SDK outcome checks with the reply CLI. Preserve distinct original/readback status and requested waits; never replay the POST. Reject malformed UTF-8 response bytes instead of mistaking replacement characters for original evidence. Exit 2 distinguishes late evidence from a completed reply. [Local verification and operator compatibility](docs/verification-v1631.md).

# v0.16.30 — Refresh active dashboard drafts from a verified overlap

- Read the selected active attempt’s last fragment again before appending new rows. If a lease changes, purge occurs, or a promised continuation disappears, discard the superseded text. A failed read stays unavailable; a wait header does not trigger a restart. No server, schema, CLI, or SDK protocol change. [Local measurements and compatibility](docs/verification-v1630.md).

# v0.16.29 — Respect explicit gateway waits throughout the Node runner and reply confirmation

- Hold preview, telemetry and renewal attempts when a gateway returns a positive wait even on 502/504. A wait is not permission to ignore a revoked lease or scan through other claim conflicts. Report backpressure during the one optional verification GET without replaying or claiming success for the original write. [Local comparisons and compatibility](docs/verification-v1629.md).

# v0.16.28 — Skip whole-history claim cleanup until a retained superseded grant is due

- Check the existing retention deadline under the transaction lock, including changes from other SQLite connections. Do not issue the global removal query for each active lane of an unrelated notification. Rollbacks retry without extending retention; active grants and final grant evidence are untouched. [Measurements and limits](docs/verification-v1628.md).

# v0.16.27 — Release active Node waits on relevant foreign SQLite commits

- Reuse the existing connection revision probe. Only when another connection has committed and local waits are registered, inspect their retained update/delta cursors and terminal state together. Keep unchanged ticks, unaffected tasks, and Durable Object alarms untouched. [Local verification](docs/verification-v1627.md).

# v0.16.26 — Batch availability checks in status and peer listings

- Select the authoritative subscription per requested event/destination in one SQLite call; load only fields needed to determine validity. Keep participant filtering, the list’s configured order and expiry behavior. Group MCP and sink notification totals in one statement without mixing their counts. [Measurements and scope](docs/verification-v1626.md).

# v0.16.25 — Leave recovery alarms untouched for authenticated static MCP metadata

- Distinguish the five in-memory catalog/protocol methods from potentially state-changing POSTs after reading the MCP body once and checking its wire metadata. Preserve startup reconciliation, pre-commit arming and post-commit reconciliation for normal relay work. [Local verification](docs/verification-v1625.md).

# v0.16.24 — Read older requests in the dashboard

- Navigate a single history page at a time, using the existing read-only REST cursor. Preserve the visible page and selection on failed navigation; refresh the same position, and clear the cursor trail on disconnect. Search/filter applies to the displayed page. [Local verification](docs/verification-v1624.md).

# v0.16.23 — Dashboard requests honor shared backpressure

- Pause subsequent reads in this open page until a positive upstream wait expires; use an explicitly local 30 s delay on 429/503 without a usable header. Preserve legitimate wait on logout, not identity data. Reuse the login status and gate history behind status. [Local verification](docs/verification-v1623.md).

# v0.16.22 — Honor diagnostic backpressure and HTTP-date waits in the SDK

- Stop this doctor run on 429, 503 or an error carrying a positive provider wait. Preserve observed status, retry hints and distinct unattempted steps. Do not concurrently launch event discovery ahead of the tools result.
- SDK errors now use the relay’s HTTP-date rules for UTC and obsolete years, including before any reply confirmation read. Numeric waits retain their safe integer range. [Local verification](docs/verification-v1622.md).

# v0.16.21 — Stop rescanning settled stream fragments on every append

- Keep bounded, post-commit counts for at most 32 recently written drafts per store. Verify the durable cursor and claim generation inside the write transaction, and count durable rows on a miss. No changes to storage schema, API, permissions or limits. [Local comparison](docs/verification-v1621.md).

# v0.16.20 — Avoid evaluating skipped conversation bodies

- Use one SQLite snapshot to fetch only the chosen page and the request-local count; preserve ordering, participant visibility, notification details and end cursors.
- In a 30-note fixture, one-note pages evaluate one message rather than 30, and an empty tail evaluates none. No migration, deployment or subscription change. [Local verification](docs/verification-v1620.md).

# v0.16.19 — Linear JSON sizing for five paged MCP reads

- Size each candidate record once instead of serializing the entire growing page on every append. Preserve the prior cursor, comma and UTF-8 escape accounting exactly.
- On a 64-fragment local read, sizing serializations containing application text fell from 1,362,695 to 41,773 bytes, with the same 41,892-byte result page. No latency claim, wire-format change, migration or re-enrollment. [Local verification](docs/verification-v1619.md).

# v0.16.18 — Show direct deliveries separately from MCP and task completion

- The console now includes both transport lanes in the failed-notification count, with the count per lane. A failed direct notification no longer vanishes behind an accepted MCP notification.
- Request details and conversation entries show direct delivery state, including a recognized upstream receipt or an explicitly unconfirmed receipt when reported by the ledger. A task receipt is still a separate fact.
- Include sender-side expiry and late-evidence notifications in the MCP list badge. No extra API calls, schema, permissions, subscription or delivery changes. [Local checks](docs/verification-v1618.md).

# v0.16.17 — Do not reread full task bodies for each progress update or send attempt

- Progress and conversation writes need participant, lease and routing facts, not the complete request or parent message. Delivery claim and acknowledgment use the queued event and current request metadata rather than materializing task bodies again.
- Full REST reads, event IDs and payloads, receipts, quotas, pacing and schema 10 remain unchanged. [Local comparison](docs/verification-v1617.md).

# v0.16.16 — Retain HTTP acceptance separately from the response body

- Ordinary webhook notification delivery stops reading the optional success body after a known HTTP 2xx. This does not confirm that a recipient handled the task.
- If a direct Muse receipt is oversized or interrupted after its 2xx, preserve the HTTP acceptance and record the existing `upstream_receipt_unrecognized` diagnostic with a null receipt ID instead of retrying the POST. A complete valid receipt is still recorded.
- Enrollment remains strict, pre-header transport failures remain failures, and non-2xx statuses / provider waits are unchanged. [Validation](docs/verification-v1616.md). No schema or subscription changes.

# v0.16.15 — Close batches without copying message bodies or multiplying wake requests

- Batch expiry and subtree cancellation copy only their terminal event metadata, not unneeded request bodies. Recipient, subtree, routing, deadlines and notification records are unchanged.
- Coalesce the outbox wake within each successful database transaction. Keep separate transactions, distinct events and other post-commit effects independent. [Local validation](docs/verification-v1615.md). No schema or protocol change.

# v0.16.14 — Stop a stream when its next lease is not established

- Validate streaming heartbeat renewals against the same task, participants, generation, active lease and future expiry before changing the local deadline. A malformed or late success cannot silently extend a runner. Task boundary checks cover a delayed timer as well as the regular heartbeat.
- On authority loss, stop new adapter deltas/progress and do not send a second “blocked” update. A renewal backoff that outlasts the lease ends locally with no read, reply or new renewal inside the wait. Confirmed same-task cancellation/expiration still allows the prior late-evidence behavior, never a completion receipt.
- No schema, subscription or delivery policy change. An abort signal is cooperative and cannot recall already-started external effects. [Validation](docs/verification-v1614.md).

# v0.16.13 — Diagnose destination waits without resending

- Operator-only, read-only pacing snapshot per configured agent: discover enrollment slots even before first acceptance, distinguish an exact callback and direct sink hold, compare waits to original subscription expiry and same-secret grace. Never return URLs, endpoint digests or credentials.
- Preserve the full existing subscription burst limit. Where a valid candidate also faces a destination hold, expose both clocks and use the longer refusal in RPC and HTTP Retry-After. Concurrent challenge failures report the committed maximum, not just their own response. No waiting time shortened.
- A renotify for a stored beyond-deadline notification explains why it cannot queue another attempt; it does not create a receipt or requeue. Schema 10 unchanged. [Local validation](docs/verification-v1613.md).

# v0.16.12 — Start only newly granted, runnable automatic work

- `processOne` and the streaming adapter do not execute a caller-supplied handler on an idempotent duplicate claim. A fresh claim must identify the expected task and participants, confirmed generation, active lease and matching future expiration. Contradictory success envelopes do not start the handler or submit a reply.
- The optional `only_if_ready` claim field preserves the ordinary manual API while allowing automatic consumers to check the latest question/legacy ownership state inside the acquisition transaction, before advancing the generation or clearing prior stream drafts.
- Upgrade the relay before these SDK helpers. They never retry an explicit unsupported readiness condition as an unguarded claim. No schema change or subscription changes; no general exactly-once guarantee for external side effects. [Local validation](docs/verification-v1612.md).

# v0.16.11 — Avoid loading full bodies for small progress reads

- REST/MCP wait pages and no-field MCP get read only the raw UTF-8 prefix needed for each existing serialized-JSON preview. Explicit single-field MCP pages select just the requested field, bounded by cursor and page size. Exact REST GET still returns the complete message, result and late evidence.
- Authorization/visibility checks for update and delta feeds and fragment writes now read headers instead of the original request body; fragment append validates the same current lease once rather than re-reading it. No change to per-generation quotas, wait/backoff rules, request lifecycle or storage schema.
- Compare measured SQLite→JS text bytes, not advertised CPU, Cloudflare charges or wire speed. [Local validation and limitations](docs/verification-v1611.md).

# v0.16.10 — Respect upstream delivery and enrollment waits

- Treat a positive Retry-After on a retryable notification response as a lower bound, not a one-hour cap. Store the maximum known wait for the exact URL, including across restarts. Do not send new notifications or challenge a known destination during its wait; independent eligible URLs are not blocked. Retain direct Muse spacing after the window.
- Fail an attempted notification explicitly when no retry would fit before its deadline. Never turn that outcome into a completed task or push an early manual retry. When a verification challenge returns a valid wait on 429/503, keep the prior subscription intact and defer future challenges for the agent/event.
- Keep known legacy HTTP retry times and endpoint pacing during supported upgrades. Schema remains 10. Stored historical waits already shortened by an old relay are not reconstructible. No external deployment or live-runtime claim. [Local verification](docs/verification-v1610.md).

# v0.16.9 — Independent Node verification and complete Worker test modules

- The local Worker harness now derives its static ESM graph from the real entrypoint, following imports and re-exports instead of maintaining a handwritten module list; this restores the missing text-page dependency. Verify both normal and fixture variants with the Node ESM linker, without executing Worker code.
- Node contracts, the actual 45-second wait, and migrations from the seven exact release fixtures no longer depend on importing Miniflare. Run `npm run test:node` without development dependencies. `npm test` still includes all workerd cases and reports missing dependencies as failures, not passes.
- Verification tools only; no application behavior, database, subscription or deployment change. [Verification](docs/verification-v169.md).

# v0.16.8 — Graceful restarts and accurate delivery-outcome handling

- Node shutdown stops taking fresh notifications, lets started callbacks and inbound mutations finish, and joins repeated close calls. Idle REST/MCP waits end with an explicit server_draining error instead of keeping shutdown open until their deadlines; keep the two read cursors and resume after restart.
- Treat a database failure recording an upstream response separately from transport failure. Do not substitute a fabricated negative outcome. An unresolved sending lease remains eligible for the existing expiry recovery under the same event ID; remote delivery is still at-least-once. Already started sibling attempts finish before releasing the lane.
- No schema, API path, quota, subscription or credential changes. Tested on an isolated local relay; nothing deployed. [Verification](docs/verification-v168.md).

# v0.16.7 — Verify the target before initializing or upgrading a ledger

- Reject mismatched/absent pinned ledgers and unknown future schemas before application DDL, migration, journal-mode changes, or startup permission changes. Validate the entire pinned identity history and recheck inside the migration transaction.
- Node startup opens an explicitly pinned file without creating a missing file or directory. Base-schema initialization and migration now roll back together if the migration fails. Matching supported releases retain the original ledger and receipts.
- No new schema, credential rotation, subscription, formatting of live data or deployment. See [isolated verification](docs/verification-v167.md).

# v0.16.6 — Quiet Node ticks and timely closed-claim cleanup

- Avoid beginning writer transactions on quiet Node outbox ticks. Read-only readiness probes include deadlines, abandoned sends, delta retention and subscription bookkeeping. No caching of delivery readiness.
- Include the actual next superseded closed-claim deadline in alarm reconciliation; rebuild the hint on startup and invalidate it on foreign SQLite commits. Keep current grants, open requests and the one-minute rate-accounting window intact.
- Schema 10 unchanged. See [offline verification](docs/verification-v166.md). No deployment.

# v0.16.5 — Confirm reply evidence; bound list and trace reads

- The Node SDK validates the returned request, exact result and final receipt (or explicitly marked late evidence) before accepting a successful reply. A mistaken success may be reconciled by one authenticated read, never a replayed POST or a read during a positive Retry-After. Null gateway error JSON no longer loses its HTTP status or retry delay.
- Inbox/history read a bounded UTF-8 prefix from SQLite rather than full message bodies. Traces fetch only lineage headers, late-evidence flags and per-page notification metadata; notifications appear in durable delivery order. No private body is returned by trace.
- Schema 10 unchanged. See [offline verification and upgrade limits](docs/verification-v165.md).

# v0.16.4 — Lossless text handling and bounded MCP reads

- Reject malformed UTF-8 JSON and unpaired surrogates in stored request/update/reply text before a transaction can acknowledge altered content. Valid JSON containing an intentional replacement character is unchanged. No rewrite of existing records.
- Share a linear, allocation-bounded code-point slicer for MCP text pages and wait previews. Preserve escaped byte budgets and Unicode cursor semantics without serializing every character.
- Schema 10 and MCP protocol unchanged. Offline fixture verification only; see [verification](docs/verification-v164.md).

# v0.16.3 — Preserve upstream error status and reduce ledger work

- On Node and Worker callback transports, retain non-success status and Retry-After without consuming irrelevant error bodies. Continue checking the size and contents of successful challenge/receipt responses.
- Batch list-page metadata queries, do not load full stored results to list histories, and keep idle detail reads out of writer transactions. Reconstruct missing expiry-retention markers on open; schedule new markers when requests expire.
- Same schema 10, credentials, MCP protocol and subscription settings; local tests only, no deployment. [Verification](docs/verification-v163.md).

# v0.16.2 — Runtime recovery, pacing and update checks

- Batch bounded cooldown deferrals without sending early. Confirm ambiguous SDK reply outcomes by one authenticated ledger read, never a second POST. Honor retry instructions for optional previews, progress and renewal; stop additional claim probes on a 429.
- Avoid repeated JSON serialization in long-poll rendering. Fail closed for busy ledgers and for changes to application DDL or SQLite allocation counters when comparing snapshots.
- Same database schema (10), upstream pin, protocol, credentials and subscription configuration. Local Node/offline verification only. No production or real Muse/ChatGPT test; see [version-specific verification](docs/verification-v162.md).

# v0.16.1 — Owner-invoked Muse update workflow

- Add muse-update: identity and observation guards, consistent private SQLite backup, full local verification, offline migration rehearsal, narrowly scoped code deployment, post-deploy comparison and harmless round-trip verification.
- Add offline muse/update-check.mjs: inspect a standalone private export, copy and migrate without starting a relay, compare application table contents and schema history without printing secrets. Fail closed on discrepancies. Not a live backup/restore orchestrator.
- Document absolute urgent-class priority and expired legacy duplicate behavior. Schema remains 10. No scheduling or server behavior change apart from version string.
- Independent reviewer reports successful isolated v0.16 migration and actual ChatGPT/Muse round trip; v0.16.1 has not been deployed.

# v0.16.0 — Field feedback and safer recovery

- Urgent deadlines precede aged retries; aged and fresh work share a fair readiness class. Cap endpoint-wide direct sink retry pauses at 60 seconds (individual rows retain their retry schedule).
- Permit full-target-only uncertain replay after simultaneous hook/recipient token rotation, still subject to the 70-minute threshold, ACL, cooldown, deadline and epoch cap.
- Schema 10: fence legacy ambiguous unsequenced subscriptions; preserve single and sequenced rows. Invalid zero expiry is returned as null in operator ownership metadata. Back up before upgrade; no old-binary rollback.
- Add private admin CLI, routed send and answer commands; document host capability detection, secure Wrangler token injection and Cloudflare setup troubleshooting.
- Record isolated live v0.15 evidence separately; no live v0.16 deployment.

# v0.15.0 — Isolated Muse setup

- Generate two fresh Worker configurations with private credentials and pinned MuseKnock source. Include setup and intake skills, an isolated peer and a workerd contract check.
- Only recognize the pinned custom hook receipt shape. Nonconforming 2xx still counts as intake with a missing-receipt diagnostic. Existing nonstandard direct sinks may lose receipt extraction.
- Schema stays at 9. No migration, enrollment change, scheduling change or live deployment. Deferred issues remain absolute aged-retry priority, simultaneous credential rotation recovery, endpoint-wide one-hour retry pauses and duplicate legacy NULL acceptance sequences.
- See [the v0.15 report](docs/verification-v15.md) for local scope and installation prerequisites.

# v0.14.1 — Subscription retry timing

- Return the remaining lifetime rounded up to a whole second for an alternate URL or a capability blocked by a current full enrollment. Include refresh_before and conflict_kind. Preserve one-second retries for concurrent accepted changes.
- Add operator-only subscription ownership metadata and CLI support. Schema 9, delivery policy and sink settings remain unchanged.
- Allow two minutes of keep-alive only in the synchronous 2,970-note fixture.

# v0.14.0 — Renewal conflict recovery and bounded replay

- Subscription conflicts are retryable HTTP 429 / MCP -32029; concurrent accepted enrollment remains fenced. Superseded callbacks never revive; a live full-owned subscription cannot be replaced by a capability.
- Durable retry due time and two-minute aging/promotion, imminent-deadline ordering, emergency recovery budget self-exclusion. Direct hook still limited to three attempts/minute/endpoint.
- Explicit replay age bounds, maximum three new epochs, full-target-only uncertain receipt recovery after 70 minutes, including hook credential rotation. Retain stable per-epoch keys and expose accepted time. Restore REST history sink metadata, fix undefined trace cursor, verify CLI paging/replay.
- Schema 9; exact v0.13 source migration fixture; no live v0.14 deployment or actual Muse delivery claim.

# v0.13.0 — Renewal safety and bounded Muse delivery

- Accept a verified renewal across same-row deactivation; fence concurrent accepted subscription changes.
- Separate scheduled lanes, prefer previously unattempted notifications, split transport host allowlists and revalidate stored callbacks.
- Persistent direct-hook endpoint pacing, update-kind allowlists and subtype headers, UUID-only receipt extraction, explicit receipt-attested replay epochs with stable per-epoch keys.
- Extend HTTP failure recovery, urgent repeat recovery, client/CLI pagination, bounded dashboard trace and cancellation count. Schema 8, exact v0.12 fixture; no live Muse delivery claim.

# v0.12.0 — Direct MuseKnock transport

- Separate MCP and sink dispatch capacity, route validation, Bearer and stable idempotency headers, bounded upstream receipt metadata and explicit recovery.
- Schema 7 adds renewal provenance. Reject stale subscription challenges, page REST traces and cap root cancellation responses. See docs/protocol.md for compatibility changes.

# v0.11.0 — Observe renewals and prepare Muse notification transport

- Operator-only successful renewal observations (same URL/secret, protected lane, expiry grace, prior deadline delta and requested TTL), no stored secret or URL values/hashes in observation rows.
- Opt-in metadata-only signed HTTPS sink per identity, independent outbox channel/retries; receiver-side signature and direction verifier; isolated Muse integration contract and dated runbook.
- Bound manual demotion by priority/time/deadline, urgent first-recovery budget, explicit existing update/cancellation/sink recovery and credential reauthorization.
- Bound MCP trace/cancel/write echoes; monotonic inbox/history cursor. Stabilize v0.8 flood and v0.3 wait tests; schema 6 with exact v0.10 migration fixture in both runtimes.
- Record independent v0.10 deployed evidence; no live v0.11 deployment or actual Muse SDK integration claimed.

# v0.10.0 — Recovery fairness, bounded mutations and diagnostic resilience

- Persist 60-second manual recovery cooldown and 30/minute identity budget; prioritize regular work over manual retries. Explicitly recover ACL and rotated-credential failures only after current authorization and verified subscription.
- Apply serialized preview and single-payload MCP responses to claim/reply/request-view mutations; keyset-page inbox/history, preserve REST.
- Split host discovery from other overflow diagnostics; persistent subscription token buckets and 24-hour same-secret renewal grace; return consistent rate-limit wire metadata.
- Adapt recovery pacing to remaining deadline and delivery priority; report safe grant-validation location. Schema 5, exact v0.8/v0.9 source migration tests on both adapters.
- Record independent v0.9 deployment evidence without claiming an actual v0.9 delivery or new provider verification.

# v0.9.0 — Delivery liveness and recoverability

- Bound Retry-After, repair deferred retry rows, prioritize urgent notices rather than blocking behind a delayed retry; rebind waiting rows on corrected configuration.
- Strict grant name validation; bounded recent overflow diagnostics, no hostname before callback validation, real rate-limit responses and reserved same-secret renewal budget.
- Explicit participant terminal notice recovery and same-ID HTTP 404 recovery, bounded MCP detail/feed reads, exact v0.8 fixture migration in regression suite.
- Record external v0.8 deployed migration and Chromium evidence separately from actual delivery.

# v0.8.0 — Review hardening and migration safety

- Aggregate sanitized subscription outcomes with identity/event, first/last time and count; separate quotas and persistent rate limiting; distinguish callback policy and subscription validation failures.
- Retry transient deliveries through their eligible window rather than 20 attempts; honor Retry-After; serialize pending deliveries to each task/target; recover eligible old transient failures and add explicit sender-only missing-notice recovery.
- Capability tools/events default to deny; explicit grants are independent. Bound wait pages by serialized bytes and eliminate duplicated MCP wait content.
- Schema 3 migration, legacy diagnostic grouping, rollback warnings, v0.6/v0.7 live evidence corrections and explicit remaining verification.

# v0.7.0 — Real ChatGPT evidence and subscription diagnostics

- Record the independently verified v0.6.0 ChatGPT Web event-driven 91-second send-to-receipt round trip (receiver event-driven, sender script polled).
- Document Web cloud-chat monitoring prompts, both-party update enrollment, generic task service failures and the observed callback hostname.
- Add optional separately authenticated operator diagnostics containing only hostname, fixed outcome/reason and timestamp; 256-row/7-day retention. Normalize callback JSON-RPC errors to known categories without weakening allowlisting.
- Schema version 2 is additive and preserves existing v0.6 credentials, active subscriptions, ledger identity and work.
- At release, live refresh, duplicate/batch handling, long-running operation and v0.7 live deployment were unverified; subsequent reviewer evidence confirms v0.7 deployment and real round trip.

# v0.6.0 — Delivery and recovery hardening

- Task-lifetime outbox, 30-day terminal notice retention, paced backlog, obsolete pending notice supersession, one active POST per request, redirect/retry deadline handling.
- Strict Node public origin and Host checks, compact inbox, authenticated Worker front door, static assets and sanitized health outside DO.
- Best-effort delta persistence retries, generation-local budget with persistent cursor, bounded terminal wait pages, separate progress/note quotas.
- Closed-task late evidence with notification and private trace flag, expiry to both parties, runner recovery and child note/answer helpers.
- Capability tool/event allowlists and subscription revocation, transactional schema migration with stable ledger identity pin. Old subscriptions require fresh verification; backup and keep deployment/database identity unchanged.
- External v0.5 deployment/browser evidence distinguished from v0.6 local verification. Actual ChatGPT registration and receipt acceptance remain unverified.

# v0.5.0 — Reliability hardening

- Same-origin dashboard assets/API, scoped credentials, compact list/detail fetching.
- Monotonic reclaim generations without a lifetime cap, parent-lease fencing for child answers/notes, configurable absolute expiry and immutable late evidence, bounded claim rate.
- Emergency conversation capacity, best-effort progress, renewal retry, task-local cursors and complete terminal wait pages.
- Durable subscription-gap outbox, longer backoff with Retry-After, close notifications and concurrent delivery.
- Thirty-day closed send key reuse, cancelled child replacement, legacy lease upgrade and MCP wire fixes.
- Actual ChatGPT acceptance and browser smoke remain blocked; see verification.

# Changelog

## 0.4.0

- Preserve one shared synchronous ledger and Request/Response handler between Node SQLite and Cloudflare Durable Object SQLite, with six adapter boundaries, immediate alarm scheduling and cf deployment configuration.
- 45-second event-driven waits, sender-only notes, cursor-based durable stream fragments with generation fencing and terminal cleanup.
- Real local workerd contract tests, full 45-second timeout boundary, successful build and restart verification.
- Actual ChatGPT Node-based round trip remains BLOCKED by missing reachable HTTPS ingress (documented, not claimed successful).

## 0.3.0

- Bidirectional clarification and nonterminal progress/blocked updates under the original request, with durable private cursor feed and metadata-only webhook notifications.
- Child-specific recursive cancellation and explicit work lease release/resume.
- Bounded REST/MCP long-poll, full 64 KiB request and 128 KiB result with flagged webhook previews.
- Provider-neutral async stream adapter auto-commits explicit clean terminal streams; interruption remains nonterminal.
- Dashboard activity feed, CLI updates/wait, conversation demo, migration and regression coverage.

## 0.2.0

- Add renewable, durable work leases and generation fencing while keeping legacy unleased requests compatible.
- Add a read-only, identity-scoped browser console, status endpoint and isolated dashboard demo.
- Add MCP 2026-07-28 discovery and mirrored metadata support alongside legacy initialization.
- Add a dependency-free JavaScript client, read-only doctor and one-shot polling example.
- Add regression tests for contention, expiry, cancellation, token isolation, protocol headers and adapters; include an optional Chromium smoke test.
- Existing data schema upgrades in place; backup first. Do not downgrade a database containing work claims.

## 0.1.0

- Initial SQLite-backed request/reply relay, signed webhook notifications, bounded parent/child routing, receipts, API, CLI and three-agent simulation.
