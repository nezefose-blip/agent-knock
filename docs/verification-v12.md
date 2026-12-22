# Verification for v0.12.0

## Previous installation

The [live v0.11 addendum](verification-v11-live.md) and [earlier tests](verification-v11.md) cover previous releases. The independent reviewer subsequently confirmed v0.11 health/schema 6, unchanged ledger, four completed and two cancelled tasks, active subscriptions expiring 2026-12-28 11:01:20.153 and 11:01:22.501 JST, operator GET 200 with zero renewal records, non-operator 401, operator POST 403 and a clean Chromium run. No v0.11 delivery or refresh was induced. This v0.12 release did not alter that installation.

## Local v0.12 evidence

- Final npm test passed 116/116 with zero failures, skips and cancellations in 48.55 seconds. Both demos, cf build and the built Worker workerd smoke passed.
- Node and actual local workerd migrations passed from v0.8, v0.9, v0.10 and v0.11 sources. The latter retains the prior observation rows and leaves new provenance fields null until another acceptance. Recovery of old data by a downgrade still requires a compatible backup.
- Mock HTTP receivers verified the direct Bearer header, event type, stable idempotency key, 401 recovery and receipt extraction. A local workerd alarm posted to a simulated custom webhook. Twenty pending sink jobs with two blocked POSTs did not prevent an MCP requested job from reaching accepted in the same drain. The two lanes still join before the next tick. No sustained throughput or real network guarantee.
- The stale subscription commit race was exercised with a saved revision, then accepted rotation, then a stale commit. No actual provider concurrency was generated.
- The new dashboard trace loop passed a JavaScript syntax check. Playwright could not launch Chromium in this environment because the executable behind /usr/bin/chromium was missing. No v0.12 browser pass claimed. The earlier intermittent load failure was not conclusively diagnosed.
- No live v0.12 deployment, real MuseKnock receipt, real Muse round trip, provider refresh, live DO alarm timing or private-address DNS behavior on Workers was verified. The sink supports explicit recovery of eligible failed notices. An upstream receipt may later expire after acceptance. Automatic receipt reconciliation is still absent.
