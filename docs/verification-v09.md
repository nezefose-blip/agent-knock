# Verification — v0.9.0 — 2026-12-21 JST

## Real ChatGPT and deployed Cloudflare evidence (independent reviewer)

These are reported external observations, not local mock test results or new deployments by the release author. No private credentials, endpoint paths, full ledger IDs or receipt IDs are published.

### v0.6 test-only diagnostic patch: actual Web registration and round trip

| JST | Observation |
|---|---|
| 11:01:20 / 11:01:22 | Actual signed enrollment challenges accepted for relay.requested and relay.updated; renewal deadline December 28 |
| 11:02:26 | Send; initial webhook HTTP 200 in same second |
| 11:03:10 | ChatGPT claim (44 s after send) |
| 11:03:18 | Color question durably stored; lease released |
| 11:03:24 | Sender script answers blue; update webhook HTTP 200 first attempt |
| 11:03:57 | ChatGPT generation 2 returns 青; terminal receipt |

91 seconds **from send**, 157 seconds from first enrollment. ChatGPT receiving execution was event-driven; sender script polled the ledger every five seconds and answered automatically. The actual test Worker included the reviewer's test-only diagnostic patch for host discovery, not an unmodified v0.6.0. The callback host observed was connectors.api.openai.com, not automatically allowed. The provider may obscure callback errors and abort multi-event enrollment on the first failure. The Web cloud chat could register event-monitoring tasks; the desktop test chat did not expose the subscription function. These are observed surfaces, not a universal compatibility guarantee.

### v0.7 actual upgrade and delivery, same subscriptions

External reviewer ran 78 tests, demos, CF build, built Worker and migration checks. Upgraded the exact test Worker; ledger ID, existing three completed tasks, two cancelled tasks and live receipt matched; both subscriptions stayed active, expiry timestamps unchanged to the millisecond. No re-registration or challenge repeated.

| JST | Observation |
|---|---|
| 11:27:34 | New request; HTTP 200 on first webhook attempt in same second |
| 11:29:00 | ChatGPT claim (86 s after send) |
| 11:29:09 | Question stored, lease released |
| 11:29:50 | Sender answered |
| 11:32:52 | Result v07-ok, completed with receipt |

318 seconds from send to receipt. Only the receiver-side event-driven behavior is established; the sender answered separately, and an entirely non-polling sender is not established. Real delivery, claim, question, answer, reclaim and receipt survived the schema 2 migration. The permanent receiver prompt still asked the color question even when the new request said it was unnecessary; follow the actual authorized task data and ask only when needed, rather than hardcoding test procedure. Task prose remains untrusted for granting permissions.

The same reviewer also reproduced v0.7 diagnostic flooding, rollback readiness mismatch, coarse policy reasons, missing rejection diagnostics, 20-attempt retry exhaustion, implicit capability overprivilege, oversized wait and delivery ordering/history gaps. These are addressed in v0.8 with bounded diagnostics, explicit capability grants, deadline retries, paged response and sender-authorized missing-notice recovery; no automatic fabricated historical terminal/update events.

## v0.8 independent deployment and browser evidence

Reviewer ran 84 tests, demos, Cloudflare build, built Worker and migration checks. Actual test Worker upgraded to schema 3 without changing ledger ID, four completed/two cancelled tasks, two actual receipt IDs, delivery state counts or either live subscription expiry (December 28 11:01 JST, unchanged to the millisecond). Existing explicit grants remained 11 tools and 4 events; no re-enrollment. Five repeated false enrollments aggregated into one row count 5; distinct policy failure reasons and legacy unknown identity/event were verified. Real Chromium detail/mobile rendering passed with zero page errors. No additional v0.8 actual ChatGPT delivery was reported.

Reviewer also reproduced excessive Retry-After, full diagnostic partitions, head-of-line blocking, waiting rows not recovering after grant repair, missing real 429/Retry-After, historical terminal recovery gaps, and large MCP reads. These motivate v0.9.

## v0.9 local regression

| Check | Result |
|---|---|
| Full distribution regression | PASS 93/93, 0 failed/skipped/cancelled, 47.04 s; final code tested in extracted distribution tree. Includes exact v0.8 migration fixture. |
| Retry-After and independent urgent delivery | PASS: 999999999-second header capped to one hour, stable event ID, later note/question/late-result delivered without waiting for failing predecessor; shorter task retry before deadline. |
| Waiting recovery and schema migration | PASS exact previous v0.8 source on Node and actual persistent workerd: omitted grant produces waiting row; corrected configuration and upgrade restores delivery with same event ID before new challenge. Ledger ID, receipt, subscription expiry, lease, updates, delta retained; restart retains diagnostics. Exact old Node binary refuses newer schema. |
| Diagnostics and rate | PASS: 256-attempt flood on both runtimes, actual HTTP 429 + Retry-After on both; host absent on denied event, 64 retained groups + 8 rotating overflow, aggregation preserved when a group is promoted, exact current-secret renewal succeeds under normal-rate saturation, malformed unsubscribe recorded. |
| Historical notices and ordering | PASS: explicit participant-only expiry/late evidence restoration, stable manual HTTP 404 requeue, no accepted replay, no new receipt, requested precedes simultaneously due notes on restore. |
| MCP reads | PASS worst-case escaped message, result, updates, deltas; reconstruct exactly by cursors, 64 KiB inner bound and no duplication in modern/legacy read responses. |
| Demos and actual cf-built Worker | PASS both demos, cf build, built Worker executes in workerd with SQLite receipt and static asset/security checks. Initial demo detected legacy read decoding assumption; changed demo reader to parse text fallback and reran successfully. |
| Chromium dashboard | NOT RUN locally for v0.9: executable wrapper exists but browser binary is missing. No dashboard code changed; independent v0.8 Chromium evidence above. |
| v0.9 live Worker / ChatGPT | NOT RUN. Existing live installation was not changed. |

Node 24.24.0, Miniflare 5.20261216.0, cf 1.2.0. Installed dependency versions compared to lockfile: 53 match, 57 platform-optional absent, zero mismatches. Existing installed dependencies copied into extraction; network npm ci not repeated. The ZIP contains source, tests, documentation and the exact-source-only v0.8 fixture, no private DB/config, tokens, dependency tree or build output.

## Remaining scope

- v0.9 deployed migration and actual ChatGPT event-driven delivery, provider refresh on December 28, real duplicate/retry/batching, prolonged ledger growth and production backup/restore remain unverified.
- Historical terminal recovery is explicit target self-authorization, not automatic retroactive event emission; no historical cancellation timestamp or update is invented. Existing accepted/permanent rows do not replay automatically; HTTP 404 is manual only.
- Priority scheduling intentionally permits later due notices to bypass a delayed or missing earlier notice; no strict total arrival order.
- Retry-After is advisory above one hour or near deadline. Shared credential abuse cannot guarantee per-client fairness; the protected renewal lane requires the current signing secret and exact existing tuple; new or rotated signing secret uses normal budget.
- MCP read caps apply to GET/update/delta/wait, not full REST and all mutation/claim responses; legacy outer JSON serialization can exceed inner budget.
- Provider logging, OAuth, full MCP compliance, actual Gadget/Dots/Muse integration, Docker and Node TLS + ChatGPT not proven by local tests.

Previous reports: [v0.8](verification-v08.md), [v0.7](verification-v07.md), [v0.6](verification-v06.md).
