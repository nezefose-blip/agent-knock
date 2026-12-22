# v0.14.1 renewal patch

Final local npm test passed 135/135 with zero skips or failures (47.91 s). Cloudflare build and built Worker smoke passed.

The independent reviewer reported a live v0.14.0 upgrade with no ledger differences, two active subscriptions expiring 2026-12-28 at 11:01:20.153 and 11:01:22.501 JST, zero renewal observations, and a clean Chromium run. Actual ownership was inferred from registration and remains unconfirmed. The reviewer reproduced an idle socket failure in the 2,970-note test (133/134). Only that fixture changes its keep-alive timeout to 120 seconds.

Local v0.14.1 tests cover a one-day conflict, one millisecond before expiry, acceptance at expiry, full-owner protection and operator-only scope/sequence visibility. No live deployment, real provider retry or Muse delivery was performed for this patch.

Outstanding review items include deadline fairness versus aged retries, endpoint-wide backoff, dual credential rotation and short-lived replay, legacy duplicate active rows with null sequences, secret retention, retry_ready_at backfill coverage and restore drills. Check the runbook before rollout.

# Verification for v0.14.0

## Independent deployed evidence supplied for v0.13

The independent reviewer reported upgrading the existing isolated test Worker to v0.13/schema 8. Ledger identity, all four completed and two cancelled requests, receipts, and notification breakdown were preserved; history added pagination metadata only. Actual ChatGPT subscriptions remained active until 2026-12-28 11:01:20.153 and 11:01:22.501 JST. Operator observation GET returned 200 with zero rows; other credentials 401; invalid enrollments did not modify observations. Reviewer reported 124 local tests and real Chromium without errors. No new ChatGPT task was sent and no sink was enabled. This is reviewer-supplied evidence, not live testing by the v0.14 author.

## Local v0.14 regressions

Final npm test passed 134/134 (48.02 seconds), zero failures, cancellations or skips.

The new tests use simulated callbacks and actual HTTP JSON-RPC, Node SQLite, virtual clocks, and the CLI subprocess. They cover:

- An active alternate URL returns HTTP 429 / -32029 with bounded Retry-After; an accepted concurrent replacement is fenced with Retry-After 1. Actual in-flight challenge survives same-row 410 and can commit. Existing unsubscribe and stale commit regressions still run.
- A capability cannot displace a live full-owned enrollment. Replacement during allowlist removal deactivates the old endpoint; restoring its hostname cannot resurrect it or expose a preview.
- An expired assertion before the one-hour window is denied. Exactly three new epochs can be created, retries of the same recovery key are idempotent, and a fourth new epoch is denied.
- Missing and rotated receipt recovery needs the full intended target, a 70-minute wait and matching stored ID (or null for absent). Sender attempts and premature or mismatched claims fail. No automatic upstream check or replay.
- A failed direct sink retry receives service under a sustained stream of fresh work; deadline-near work is preferred over ordinary traffic. Per-endpoint pace remains unchanged (three attempts/minute).
- Emergency budget counts other events, not the same recovery row; per-event cooldown is still enforced, including direct sink failure.
- HTTP 422 recovery, CLI replay and pagination, history sink metadata, undefined trace cursor, and complete paginated REST trace across 26 requests.

The exact v0.13 runtime was captured before changes and tested on Node and actual local workerd alongside v0.8–v0.12. The upgrade check preserves ledger identity, subscriptions, receipt, outbox ID, work lease, conversation, delta and diagnoses; existing observations are unchanged. No code-only rollback. Both demos, Cloudflare build and built Worker smoke passed.

## Known limitations

- v0.14 has not been deployed to the test Worker. Before deployment, back it up, check the existing callback host allowlist includes connectors.api.openai.com, preserve capability event grants, and keep the sink disabled. Use the same ledger instance. Do not fabricate a renewal for observation.
- Real provider retries after HTTP 429, actual December 28 secret/URL renewal, upstream MuseKnock receipt format and deduplication, a real Muse round trip and long-running cloud alarm behavior remain unverified.
- A verified same-row in-flight refresh still wins over a concurrent unsubscribe within its challenge window; a later accepted enrollment still fences earlier challenges. A different live URL is not silently replaced. A full owner can explicitly unsubscribe, and an expired full enrollment may be replaced by another currently authorized credential.
- Retry prioritization is not a hard deadline guarantee; aged retries may outrank urgent fresh arrivals and direct hook throughput remains at most three attempts/minute. There is no way to deliver every event under sustained overload or reserve upstream capacity from other sources.
- Uncertain replay is explicit human attestation, can duplicate already-delivered notifications, and is limited rather than exactly-once. A UUID-shaped upstream ID is still untrusted; concealing all possible information encoded by a malicious upstream in valid UUIDs is not established. Legacy unidentified receipts receive a diagnostic when current matching direct-sink configuration proves it; older ambiguous history is not fabricated.
- Direct sink default update kinds remain question/answer/blocked. Explicitly reauthorize note/progress before upgrading if old queued kinds must remain eligible.
- Browser smoke attempted but could not launch Chromium: Playwright browser binary unavailable. Built Worker assets are verified; no new real browser pass claimed for v0.14.

See [prior v0.13 verification](verification-v13.md) and [renewal runbook](renewal-observation.md).
