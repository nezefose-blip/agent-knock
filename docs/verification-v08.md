# Verification — v0.8.0 — 2026-12-21 JST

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

318 seconds from send to receipt. Clarification from v0.9: only the ChatGPT receiver-side event-driven behavior was established; the sender answered separately and an entirely non-polling sender was not established. Real delivery, claim, question, answer, reclaim and receipt survived the schema 2 migration. The permanent receiver prompt still asked the color question even when the new request said it was unnecessary; follow the actual authorized task data and ask only when needed, rather than hardcoding test procedure. Task prose remains untrusted for granting permissions.

The same reviewer also reproduced v0.7 diagnostic flooding, rollback readiness mismatch, coarse policy reasons, missing rejection diagnostics, 20-attempt retry exhaustion, implicit capability overprivilege, oversized wait and delivery ordering/history gaps. These are addressed in v0.8 with bounded diagnostics, explicit capability grants, deadline retries, paged response and sender-authorized missing-notice recovery; no automatic fabricated historical terminal/update events.

## v0.8 local scope

Node 24.24.0, Miniflare 5.20261216.0 (actual workerd runtime), cf 1.2.0, Linux. All test callbacks/identities are disposable local fixtures. Exact previous v0.7 source was used with persisted Node SQLite and actual workerd storage; verified ledger ID, subscriptions/expiry, original receipt/event ID, lease, updates, delta, delivery before refresh, and migrated diagnostics without fabricated actor/event. Schema 3 prevents code-only rollback. See cloudflare.md.

| Check | Result |
|---|---|
| Full regression suite from extracted distribution | PASS 84/84, zero failures/skips/cancellations, 56.58 s. Initial run caught one legacy wait assertion that expected duplicated structuredContent; updated the contract assertion and reran the entire suite. |
| Node and workerd diagnostic flood | PASS: 256 consecutive attempts after genuine records, genuine groups preserved, fixed rates/bounded group counts, secret/path marker absent; separate full credential budget. |
| Failure taxonomy and default-denied capability | PASS on both adapters; policy and pre-challenge validation failures distinguished, explicitly granted event still enrolls, omitted grants list/call/subscribe denied. |
| Delivery retries/order | PASS: simulated beyond 20 attempts, original endpoint redirect retry, long Retry-After ends at deadline rather than early send, independent tasks proceed while earlier same-target task retries. |
| Historical recovery | PASS: sender reauthorizes missing notice once; existing event ID not duplicated, recipient and closed task forbidden. |
| Worst-case escaped wait | PASS: full 64 KiB request / 128 KiB result, escaped updates and all 128 KiB deltas; each REST page at most 64 KiB, no lost entries/cursor stalls; MCP page occurs once. |
| Exact v0.7 → v0.8 migration | PASS Node and actual persisted workerd, with retained active subscriptions/expiry, ledger ID, receipt, event ID, lease, updates, fragments and delivery before refresh. Legacy grouped diagnostics survive restart. Node fixture recovers old retry-limit event with unchanged ID, does not recover revoked event, and exact old binary refuses schema 3. |
| Demo, conversation demo, cf build and built Worker smoke | PASS, actual built Worker executed in workerd with SQLite receipt and static asset/security checks. |
| Real Chromium dashboard | BLOCKED: wrapper /usr/bin/chromium exists but /usr/lib/chromium/chromium executable is absent. Browser test attempted and failed to launch, not a dashboard pass or reproduced dashboard bug. |
| Cloud deployment / provider refresh / production operation | NOT RUN for v0.8. |

Exact migration check: `node scripts/check-v07-upgrade.mjs /path/to/exact-v0.7-source`. Both extracted source trees need the pinned dependencies. Installed dependency versions compared with lockfile: 53 match, 57 platform-optional absent, zero mismatches. Existing dependencies were copied into the extracted archive; fresh network npm ci was not performed. No keys, local DB, dependency tree or build products are included in the distribution.

## Remaining verification and constraints

- Real v0.8 redeployment against the same dedicated live test environment and its explicit grants: not performed by this release author.
- Provider-initiated refresh around 2026-12-28, real retry/duplicate delivery, batching, unsubscribe and long-term ledger growth/compaction. Local retry/refresh tests do not establish actual provider behavior.
- Real v0.8 browser regression (blocked by missing binary), actual Node TLS + ChatGPT E2E, Docker, OAuth, full MCP conformance, actual Gadget/Dots/Muse integration, production snapshot restoration and provider log inspection.
- Wait pages cap inner serialized payload; legacy MCP text envelope can add escaping overhead. Full result retrieval remains deliberately separate. Explicit event grants can deliver payload previews even when tools are denied.
- Existing missing historical requested notifications are restored only by an authorized sender for open tasks; old accepted notices and absent historical terminal/update records are not synthesized.
- Subscriptions with missing capability grant lists require configuration before upgrade; explicit existing live grants remain intact. No code-only downgrade of a migrated schema.

Historical verification: [v0.7 release and corrected live v0.6 report](verification-v07.md), [v0.6 local](verification-v06.md), [v0.5](verification-v05.md), [v0.4](verification-v04.md).
