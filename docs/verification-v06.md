# Verification — v0.6.0 — 2026-12-21 JST

## Highest-priority gate: actual ChatGPT — NOT VERIFIED

An independent reviewer reported actual v0.5.0 deployment to a disposable Cloudflare Worker and a successful HTTPS exchange using simulated agent clients, including real workerd alarms, question/answer/note/delta/receipt and 45-second waits (3.47 s early wake and 45.12 s timeout). They also independently ran 63/63 tests and a real Chromium smoke test (login, trace, conversation, filter, XSS, mobile and identity isolation). These are reviewer-reported **v0.5** results, not a v0.6 cloud deployment or real ChatGPT execution.

The reviewer has prepared a reachable HTTPS entrance for the next enrollment experiment. This development environment was not given the URL, disposable credential or enrollment evidence. No production connector or automation was modified.

| Gate | Status |
|---|---|
| Reachable HTTPS entrance | Reviewer reports available for the isolated v0.5 test Worker |
| v0.6 deploy to that entrance | NOT RUN |
| Register AgentKnock capability URL in actual ChatGPT | NOT VERIFIED |
| Actual callback hostname and signed subscription challenge | NOT OBSERVED |
| relay.requested appears in and wakes a real designated chat | NOT OBSERVED |
| Real ChatGPT question → sender answer → terminal receipt | NOT OBSERVED |
| Actual event display, usage/eligibility limitations | NOT OBSERVED |

Follow [live-test.md](live-test.md) for the isolated test and evidence format. A simulated HTTPS round trip, local workerd, and accepted webhook are not equivalent to real ChatGPT execution. Do not present v0.6 as production-ready before this gate passes.

## v0.6 local evidence

Environment: Node 24.24.0, real Miniflare 5.20261216.0/workerd, cf 1.2.0, SQLite on Linux. Outbound callbacks are simulated and all test credentials are random, disposable. No real model calls, production resource changes or account-side backup/restore.

| Check | Result |
|---|---|
| Complete suite from extracted release | PASS: 74/74; zero failures, skips or cancellations; 47.35 s |
| Shared Node and actual workerd contracts | PASS: six identical contracts per backend |
| Old v0.5 → v0.6 Node SQLite upgrade | PASS: exact previous source fixture; old receipt, active grant, event ID, update and delta survive; fresh subscription requeues |
| Old v0.5 → v0.6 real workerd persistent SQLite upgrade and restart | PASS: exact previous source fixture, same persistent DO identity; old and new receipts, active grant, event ID, update and delta survive |
| Node public Host/origin and proxy simulation | PASS; unknown Host with matching spoofed Origin rejected, exact HTTPS origin and direct loopback accepted |
| Actual workerd front-door test | PASS; sanitized health and static assets do not create DO DB, invalid unauthenticated requests also do not instantiate ledger |
| Two local HTTP/MCP demos | PASS; question, answer, progress, delta and terminal receipt preserved; stale undelivered progress doorbell superseded |
| cf Worker build and built artifact re-execution | PASS; real workerd, SQLite receipt, static asset/security headers and log controls in generated config |
| Exact v0.6 production deployment or account-side log inspection | NOT RUN |
| Real Chromium v0.6 browser smoke | BLOCKED in this environment: /usr/bin/chromium wrapper exists but its executable /usr/lib/chromium/chromium is missing. v0.5 external browser success is not a v0.6 browser run. |
| Full MCP conformance, OAuth, actual Gadget/Dots/Muse runtime | NOT RUN |

Regression tests added for v0.5 review: 8-day subscription gap on 30-day task, paced enrollment recovery, supersession; Host allowlist; 30 long requests with compact inbox and full claim; redirect retry without following and lifetime-bounded Retry-After; real workerd unauthenticated/static/config front door; lost delta response stable key and persistent delta failure preserving terminal result; expiry on both parties, immutable late evidence for cancelled requests, trace metadata; runner cancellation late evidence; note/progress independent quotas and blocked reservation; capability tool/event allowlists and revocation; ledger pin and future-schema rejection.

Inherited cases continue to include 45-second waits, early wake, no periodic Node DB reads, cancellation/in-flight HTTP response evidence, parallel independent delivery, lease fencing, reclaim/renew/release, terminal pagination and fresh generation delta budget. Assertions reflect the intentional changes to cancellation late evidence, subscription scope, supersession, update quotas and terminal paging. No original cases removed.

Exact previous-version migration verification is reproducible with `node scripts/check-upgrade.mjs /absolute/path/to/extracted-v0.5-source` with the pinned dev dependencies available in both trees. It uses only temporary database paths and local workerd, not production data. Migration requires fresh verified subscriptions because older authorization provenance cannot be recovered; retain old receipts, pin ledger_id after upgrade and preserve Worker/class/instance names. Reset both cursors and drain paginated terminal responses.

Build/install caveat: a previous fresh offline npm ci was blocked by an absent zod package in cache. The installed dependency set was checked against the release lock (53 matching installed versions, 57 platform-optional packages absent), copied only into a disposable fresh extraction, and used for release testing. Dependencies and generated bundles are not shipped. A clean network install was not repeated.

## Earlier evidence

[Local v0.5 verification](verification-v05.md) · [Local v0.4 verification](verification-v04.md).

For eventual live evidence, record exact callback hostname, redacted request/event/receipt IDs, state and HTTP status; never store capability path, tokens, signing secrets, headers, private messages or full callback URLs.
