# Verification — v0.4.0 — 2026-12-21 JST

## Priority gate: actual ChatGPT round trip — BLOCKED, NOT PASSED

The exact distributed v0.3.0 ZIP was extracted and started as Node.js 24.24.0 on loopback with a disposable database and separate random test-sender/test-chatgpt identities. Only the receiving identity enabled the private capability URL. Verified over real local HTTP: health (v0.3.0), capability authentication, legacy initialize, and relay.requested discovery. No existing Muse/Dots connector, account, or production automation was modified.

| Required observation | Result |
|---|---|
| Public HTTPS entrance to the Node test process | BLOCKED. cloudflared and a reachable authorized test host are unavailable in the execution environment. An unauthenticated connection probe to api.trycloudflare.com timed out after 6 seconds. |
| Add this MCP server to actual ChatGPT using private capability URL | NOT ATTEMPTED: no reachable HTTPS URL. Local capability authentication does not prove ChatGPT registration. |
| Actual callback hostname / verified challenge | NOT OBSERVED; do not infer a host from simulated callbacks or the old production connector. |
| relay.requested wakes the designated ChatGPT conversation | NOT OBSERVED; no subscription created. |
| How the event appears in the ChatGPT conversation | NOT OBSERVED. |
| Question → answer → terminal receipt from the real ChatGPT | NOT OBSERVED. |

The blocker was reported before modifying independent code. The documented event support is a premise, not proof of account eligibility or successful enrollment. See [live test runbook](live-test.md). Actual ChatGPT success remains the highest-priority release acceptance gate; **do not call this release production-ready or claim an actual AI round trip**.

## Reproducible local verification

Environment: Node.js 24.24.0, Miniflare 5.20261216.0 with real workerd 2026-12-16 and SQLite Durable Object storage, Cloudflare CLI 1.2.0, Linux. Mock outbound callbacks only; no real account credentials or production resource changes.

| Check | Result |
|---|---|
| All 36 inherited regressions | PASS |
| 5 identical shared contracts × Node and actual workerd DO SQLite (10 runs) | PASS |
| v0.3 Node database migration to v0.4, active lease and prior receipt preserved | PASS |
| Sender note authorization and reserved answer capacity | PASS |
| Partial fragments: generation fencing, duplicate conflict, 128 KiB total cap, 24h terminal retention, immutable receipt | PASS |
| DO partial stream and current lease survive full workerd shutdown/restart | PASS |
| Both backends full 45-second wait with SDK default 60-second timeout | PASS (parallel test elapsed about 45.2 seconds; both returned timed_out=true, terminal=false) |
| Both backends old 8-second threshold exceeded and committed delta/cancel wakes wait | PASS (~9.3 s Node; ~9.5 s DO); Node instrumentation confirms no periodic DB reads |
| Signed request/question/note/answer/completion webhook via DO alarm (and Node interval) | PASS with simulated HTTPS endpoint; no real callback was contacted |
| Stream 200ms tail flush before terminal result, failed stream retains fragment without receipt | PASS on both |
| Cloudflare CLI build of actual Worker and assets | PASS; built config includes sqlite export, secret binding, observability off and logpush false |
| Built Worker bundle re-run in workerd, asset/security headers, real SQLite receipt | PASS |
| Actual production Cloudflare deployment / provider-side DNS behavior | NOT RUN |
| Browser UI smoke, full MCP conformance, OAuth and real Gadget/Muse runtime | NOT RUN; intentionally deferred |

Run npm ci, npm test, npm run demo, npm run demo:conversation, npm run build:worker and npm run test:built-worker. The development dependencies are pinned in package-lock.json; Node runtime itself remains dependency-free. The shared contracts run on real workerd, not a mock adapter or D1. Production callback TLS/DNS and actual account behavior remain unvalidated.

## Evidence recording rules

For the eventual live test, record only exact callback **hostname**, reply and event IDs (redacted where appropriate), message kind, state and HTTP status. Never save capability URL paths, agent tokens, signing secrets, headers, full callback URLs, private conversation content or provider credentials in this repository. Record whether the UI accepted the private URL, whether the subscription challenge succeeded, and how the event appeared in the actual chat. A receipt is the only terminal acceptance evidence.
