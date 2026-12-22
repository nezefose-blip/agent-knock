# Verification — v0.10.0 — 2026-12-21 JST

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

## v0.10 local regression

| Check | Result |
|---|---|
| Full regression | PASS 102/102, 0 failures/skips/cancellations. |
| Manual recovery | PASS 200 blocked repeats after the first explicit requeue, stable event ID, actual HTTP 429/Retry-After, a new request delivered ahead of the manual terminal backlog; current ACL and verified rotated-credential recovery only by authorized participant. |
| Bounded mutation/list wire | PASS large control-character inputs, both MCP versions, single payload, lease token/receipt retained, legacy reply wire below 64 KiB, list pages reconstruct all IDs, REST exact result. |
| Diagnostic / rate | PASS separate overflow partitions, normal bucket burst 30 then one token every two seconds, verified same-secret renewal after expiry under normal bucket saturation, safe location for grant typo. REST and both MCP versions send 429 and Retry-After. |
| Pacing | PASS actual Node drain of 100 re-bound requested rows scheduled within 2.5 seconds of a 10-second remaining window; exact v0.9 fixture migration repairs 100 deferred rows and keeps event identities. |
| Both adapters | PASS shared recovery cooldown and claim/reply contract on Node and actual workerd. Exact v0.8 and v0.9 fixtures on persistent Node/workerd preserve ledger ID, receipt, subscription expiry, lease, updates and deltas; authenticated callback delivery before re-enrollment, second restart and rollback fence. |
| Demos and cf-built Worker | PASS both demos, cf build, actual bundle running in workerd with SQLite receipt and static assets. |
| Live v0.10 Worker / ChatGPT / Chromium | NOT RUN locally. No existing live deployment, subscription or automation modified. Browser binary not available in the local environment; external v0.9 Chromium evidence above. |

Node 24.24.0; installed dependencies from existing locked tree, no fresh network npm ci. The ZIP contains source, docs, CI/tests and source-only exact v0.8/v0.9 fixtures, no private database/config, signing credentials, installed dependencies or build output.

## Remaining scope

- Live v0.10 deployment/migration, fresh actual delivery, December 28 provider refresh (including whether signing secret changes and timing), real duplicates/retries/batching, long-term growth, and production backup/restore remain unverified. The old test-specific permanent instruction may cause unnecessary questions; do not change it silently while observing renewal.
- Recovery requires current ACL and explicit authorization, never automatically replays accepted events or guesses historical updates. Manual retries are lower priority than regular work and can be delayed by sustained normal traffic. Permanent HTTP failures other than eligible 404 or explicit ACL/credential failure are not automatically recoverable.
- Protected renewal lane requires existing valid provenance, same secret and exact tuple within expiry plus 24 hours. New or rotated signing secret uses the normal bucket; shared credential abuse can still deny individual fairness. A flood of distinct disallowed hosts can still rotate the host-specific overflow cache.
- Priority scheduling does not guarantee arrival order; pacing cannot guarantee HTTP delivery before deadline under network failures. REST still returns full bodies. MCP metadata-only trace has no new hard byte cap; existing GET/update/delta/wait legacy escaping may exceed their inner byte budget.
- Provider logs, OAuth, full MCP compliance, actual Gadget/Dots/Muse integrations, Docker and Node TLS+ChatGPT not proven. The reviewer reported a v0.9 timing-dependent failure without a test name; no specific deterministic fix is claimed.

Previous reports: [v0.9](verification-v09.md), [v0.8](verification-v08.md), [v0.7](verification-v07.md), [v0.6](verification-v06.md).
