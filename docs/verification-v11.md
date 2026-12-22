# Verification — v0.11.0 — 2026-12-21 JST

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

## v0.9 independent deployment and browser evidence

The reviewer reported 93 tests (one timing-dependent failure under load, isolated rerun passed in 218 ms; exact test not identified), demos, build and migration checks. Actual test Worker v0.9/schema 4 preserved ledger ID, counts, receipts, notification states and both active subscriptions with unchanged 2026-12-28 11:01 JST expiry; existing explicit 11 tool / 4 event grants remained unchanged. Diagnostics grouped old repeated trials and Chromium reported zero errors. No new v0.9 actual ChatGPT delivery was attempted.

Reviewer reproduced HTTP 404 manual-recovery spam (201 posts for 200 attempts) and starvation, nonrecoverable ACL/credential failures, large MCP claim/reply/list outputs, diagnostic overflow eviction, expired same-secret renewal failure, near-deadline pacing loss, missing rate-limit wire metadata, and unhelpful grant validation. These are the v0.10 regression targets.

## v0.10 independent deployment and browser evidence

Reviewer reported 102 tests, 100/102 under load (v0.8 flood test assumed a fixed bucket count despite refill; v0.3 wait had timing dependence), both demos, cf build and exact v0.8/v0.9 fixture migration. Actual test Worker upgraded to schema 5 without changing ledger ID, counts, receipts, delivery states or both active subscriptions (December 28 11:01 JST, unchanged). Existing explicit grants remained 11 tools/4 events. Diagnostic grouping and browser rendering passed with zero Chromium errors. No new actual v0.10 ChatGPT delivery was attempted.

Reviewer reproduced starvation of manual requested notices by regular notes, missing explicit update/cancel recovery and rotated 404 recovery, oversized trace/cancel/echo, lack of renewal observations, same-millisecond list omissions and nondeterministic tests. These are regression targets for v0.11. The renewal deadline is an observational opportunity, not a guarantee of provider refresh.

## v0.11 local regression

| Check | Result |
|---|---|
| Full regression | PASS 110/110, 0 failures/skips/cancellations, 47.92 seconds. |
| Renewal observation | PASS Node and actual workerd: accepted first registration, same-secret refresh, expired grace, secret rotation, operator-only access, failed attempts do not overwrite, no secret/URL/hash in observation data. |
| Signed metadata-only sink | PASS Node and actual workerd: independent queued HTTPS callback, signature, direction and target validation, question/answer and receipt, revocation fencing; simulated receiver, not actual Gadget SDK. |
| Recovery and priority | PASS existing failed updated/cancelled and verified rotated-credential 404 recovery, no unauthorized or accepted replay; manual requested ahead of 2,970 notes, bounded urgent first-recovery budget. |
| MCP and list cursors | PASS 151 historical children, bounded trace pages/cancel/update/delta echoes under hostile escaped inputs, monotonic inbox cursor. |
| Migrations | PASS exact v0.8/v0.9/v0.10 source fixtures on Node and actual workerd; schema 6 additive, old subscriptions and expiry kept, no historical renewal observations invented, rollback fence. |
| Demos and Worker | PASS both demos, cf build, actual built Worker bundle running in workerd with SQLite, secret/log settings, static assets and receipt. |
| Actual v0.11 deployment, new ChatGPT delivery, renewal, Muse, Chromium | NOT RUN locally. No live Worker, subscription or existing MuseKnock changed. |

Node 24.24.0; dependencies from existing locked tree, no fresh network npm ci. Local test fixtures simulate signed callback recipients; actual provider delivery evidence is limited to earlier independent reports above.

## Remaining scope

- Deploy observation-compatible v0.11 to the exact authorized test Worker before the provider refresh (the known expiry is December 28, 11:01 JST); preserve the ledger, explicit grants, signing credentials and existing ChatGPT receiving task. See [renewal observation](renewal-observation.md). Observe actual renewal timing, whether credentials/URL changed and protected admission lane without inferring missing values. No new external delivery, provider refresh or long-running operations have been verified for v0.11.
- Actual Muse/Gadget SDK callback/intake, durable deduplication and side-chat routing are not demonstrated. The optional signed sink is only the shared transport contract; [Muse integration](muse-integration.md) defines the next real integration gate. No installation skill claiming actual Muse integration is provided.
- Recovery requires current ACL and explicit authorization, does not replay accepted rows or guess missing historical updates. A high-volume backlog can still miss deadlines; priorities and retries cannot guarantee arrival order. Shared-credential abuse can still deny individual fairness; distinct disallowed hosts can rotate the diagnostic overflow cache.
- Protected renewal lane requires exact same-secret tuple and provenance within expiry plus 24 hours. Rotated signing secret uses the normal bucket. The immediately previous historical row for legacy records may be ambiguous; the new sequence resolves future acceptance order.
- REST may return full bodies; MCP uses compact previews/pages where documented. Descending history needs a new scan to discover newly inserted rows. Provider logs, OAuth, full MCP compliance, production backup/restore, duplicates/batching in the real provider, long-term growth, Docker and Node TLS+ChatGPT are not proven.

Previous reports: [v0.10](verification-v10.md), [v0.9](verification-v09.md), [v0.8](verification-v08.md), [v0.7](verification-v07.md), [v0.6](verification-v06.md).

**Post-release:** [live v0.11 deployment verification](verification-v11-live.md) records the actual schema 6 upgrade and preserved subscriptions. The source ZIP predates this evidence.
