# Verification — v0.7.0 — 2026-12-21 JST

## Live ChatGPT E2E gate — PASS on v0.6.0

The reviewer reported a successful registered custom MCP plugin, actual Cloudflare test Worker/SQLite DO (v0.6 with a test-only diagnostic patch, not the pristine release), dedicated disposable identities, signed webhook subscription and real ChatGPT Web cloud-chat execution. The receiving ChatGPT woke from events, not polling; the sender script polled the ledger every five seconds and auto-answered. This establishes that the v0.6 design can complete a real event-driven conversation. It is not production load or uptime evidence, and was not itself a live deployment of v0.7.

### Reviewer-reported timeline (2026-12-21, JST)

| Time | Observed event |
|---|---|
| 11:01:20 / 11:01:22 | relay.requested and relay.updated verified by actual signed challenge; refresh deadline December 28 |
| 11:02:26 | Sender created one test request; first webhook accepted HTTP 200 in the same second |
| 11:03:10 | ChatGPT claimed the request after 44 seconds |
| 11:03:18 | Question asking which color durably saved; lease released |
| 11:03:24 | Sender answered blue; first relay.updated webhook returned 200 |
| 11:03:57 | Real ChatGPT acquired generation 2 and returned blue (reported Japanese result 青), terminal receipt issued |

**Elapsed 91 seconds from sending to receipt; 157 seconds from first subscription to receipt.** All three acceptance conditions passed: actual event wake-up, conversation question stored, immutable terminal receipt present. HTTP webhook acceptance is kept distinct from AI completion. A read-only query of the installed AgentKnock verify MCP connector at 11:08:19 JST separately confirmed both subscriptions active, refresh_before 2026-12-28 11:01:20/22 JST, no open incoming tasks and three completed tasks in aggregate. That aggregate status confirms connection/read access and active subscriptions; the exact individual receipt/timestamps and no-poll behavior above are attributable to the reviewer, not inferred from totals. No private URL, token, signing secret, ledger ID or raw request/receipt ID is included.

### Live findings

- Browser-based dedicated Web cloud chat with a monitoring instruction registered subscriptions. A desktop chat in this test reported no registration tool. Registration is platform-side, not a regular relay tool. The Web result does not prove all desktop/dot surfaces unsupported or supported.
- The first attempts with an empty callback allowlist reported a generic unexpected task-service error; the platform did not surface the original data.host. Reviewer inspected a restricted diagnostic record on the disposable deployment. Observed callback hostname: connectors.api.openai.com. The relay does not automatically allowlist it.
- The reviewer observed multi-event subscription setup abort at the first failed requested event without trying updated on two attempts. On failure, correct the cause, retry the full set and verify both active.
- The test sender was not subscribed to updates, so its question-notification remained undelivered and was superseded at closure. The sender script polled the ledger every five seconds and automatically answered; only ChatGPT wake-up itself was event-driven. For interactive agent-to-agent use enroll the sender for relay.updated.
- v0.7 adds bounded operator-only callback attempt diagnostics and returns known JSON-RPC callback-error categories, while retaining strict validation and challenge verification.

### Remaining live checks at the time of the initial v0.7 release

- Actual provider-initiated renewal around 2026-12-28, repeated delivery/duplicate tolerance, batching semantics and prolonged storage growth.
- v0.7 deployment and the same actual ChatGPT E2E flow after the changes; v0.6 evidence remains version-specific.
- Actual Node TLS endpoint with ChatGPT, browser regression on v0.7, Docker, OAuth, full MCP conformance, real Gadget/Dots/Muse integration and production backup/restore.

## v0.7 local verification

Node 24.24.0, Miniflare 5.20261216.0 / actual workerd, cf 1.2.0, Linux. Tests use simulated callback destinations and disposable local credentials only. No test changed the live AgentKnock connection, subscriptions or deployment.

| Check | Result |
|---|---|
| Full suite on fresh archive extraction | PASS: 78/78; zero failures, skips or cancellations; 46.66 s |
| Node and actual workerd operator diagnostics contract | PASS; restricted token, reverse scope isolation, categorized 302/403/503 and challenge failures, actual signed challenge, no payload/URL/secret in results |
| Local new / renewed subscription, same ID | PASS, both Node and actual workerd |
| Diagnostics bounds and TTL cleanup | PASS; 300 entries reduced to 256; seven-day expiry removed; opt-in and token separation |
| Transport error classes | PASS; known connection/TLS/timeout reasons, opaque errors generic; no raw message |
| Actual v0.6 → v0.7 migration with Node DB | PASS; existing ledger identity, receipt, active grant/updates/delta, subscriptions and event ID unchanged; old subscription delivered new work before refresh; subsequent restart retains diagnostics |
| Actual v0.6 → v0.7 migration with persisted workerd DO | PASS; same checks, actual workerd storage/restart |
| CLI build, built Worker and two local demos | PASS from fresh archive extraction; real built Worker executed in workerd with SQLite receipt and asset/security checks |
| Real browser v0.7 | NOT RUN here; previous environment lacked executable; reviewer passed v0.5 |
| v0.7 live ChatGPT or cloud deployment | NOT RUN by the release author; later passed by the reviewer (see current verification) |

Exact previous release upgrade check: `node scripts/check-v06-upgrade.mjs /absolute/path/to/extracted-v0.6-source` with pinned dev dependencies in both trees. Migration adds schema 2 and preserves v0.6 subscriptions; the older v0.5 provenance rule still applies to direct upgrades. See cloudflare.md. The 74 v0.6 regression tests remain, with the future schema rejection assertion adapted to multiple schema records and MCP metadata version assertion tied to the release manifest (rather than a stale literal). Four new test cases cover the above diagnostic behavior.

Pinned installed dependencies checked against package-lock.json (53 matching installed versions, 57 platform-optional packages absent); the archive excludes dependencies and build outputs. A clean network install was not repeated in this environment (prior offline cache was missing zod). The external live evidence and local test evidence must not be conflated.

Historical evidence: [v0.6 local report before live test](verification-v06.md), [v0.5](verification-v05.md), [v0.4](verification-v04.md).
