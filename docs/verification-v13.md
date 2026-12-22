# Verification for v0.13.0

## Independent deployed evidence supplied for v0.12

The independent reviewer reported updating the isolated test Worker to v0.12/schema 7 and observing the same ledger and all receipts (status difference only as_of). The two actual ChatGPT subscriptions remained active, with renewal deadlines 2026-12-28 11:01:20.153 and 11:01:22.501 JST. The operator renewal observation GET returned 200 with no rows, other credentials 401; artificial failed attempts did not alter observations. The reviewer reported 116 local tests and a clean real Chromium dashboard. No new ChatGPT task or sink was enabled. Earlier real ChatGPT round trips remain documented in the version-specific files, including the sender polling qualification.

## v0.13 local regressions

Final npm test: 124/124 passed, zero failed/skipped/cancelled (48.31 s). Both demos, cf build and built bundle workerd smoke passed.

- Same-row deactivation from 410 or unsubscribe does not reject a successfully verified renewal; a later accepted enrollment still fences stale commits.
- Direct mock custom-hook transport uses stable per-epoch keys, validates UUID-shaped receipt IDs, never treats plain 2xx acceptance as completed downstream work, and requires explicit human-attested expired/suppressed status for a new replay epoch. No automatic status lookup or replay.
- Pacing persists per endpoint and defaults to 20 seconds between direct posts; default update filter suppresses notes/progress. A removed callback host no longer remains authorized through the sink host list.
- Independent Node ticks and actual local workerd alarm refill verified using stalled MCP callbacks and healthy sinks. The workerd test uses a generic HMAC sink to exercise multiple batches without a 20-second direct-hook pace; direct hook headers and alarm path are checked separately.
- Route recipient grant and exact idempotent retry after grant removal covered. Existing migration fixtures exercise five historical versions on both runtimes. No code-only rollback.

## Limits and not yet verified

No v0.13 live Worker deployment, ChatGPT refresh, MuseKnock live response shape/receipt, seven-day upstream deduplication, or actual Muse receiving-chat round trip. Neither the real cloud alarm lifecycle under prolonged outages nor provider duplicate/batch behavior is established by local workerd. The existing test Worker is intentionally not altered by the release author. The operator must inspect upstream status before replay; the local relay cannot independently validate that attestation. Continuous fresh traffic may delay existing retry rows; pacing does not reserve upstream capacity against other sources. Recovery still uses bounded per-identity budgets, not bulk credential recovery. Broad migration of existing data is tested, but prior malformed receipt IDs are deliberately nulled in schema 8. No v0.13 Chromium pass: Playwright browser binary is unavailable in the execution environment; JS syntax and built asset tests pass.

See [v0.12 local verification](verification-v12.md) and [renewal observation](renewal-observation.md).
