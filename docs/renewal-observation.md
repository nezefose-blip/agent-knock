# Observe the actual ChatGPT renewal by December 28, 2026

The reviewer's isolated Worker has two live subscriptions with the same
refresh_before (December 28, 2026, approximately 11:01 JST). This is an
observational run, not a fresh enrollment experiment. The reviewer already upgraded through v0.14.0 with both subscriptions intact. If upgrading again, deploy v0.14.1 before
the provider renews (as soon as possible), not just at the deadline.

## Upgrade without disturbing the provider

1. Record authenticated current status, ledger identity, both subscription
   expiries, and sample receipts. Take a consistent backup of the exact existing
   test Worker/class/DO instance. Preserve its private config, existing
   AGENT_KNOCK_CONFIG secret, expectedLedgerId and explicit capability grants. Verify that callbackHosts still contains connectors.api.openai.com (as independently observed) before deployment. Preserve grants exactly; do not add or enable a sink in the same deployment.
2. Deploy the v0.14.1 bundle to the **same authorized isolated Worker**. Do not
   create a fresh Worker/name/instance, overwrite provider credentials, or
   modify the receiving ChatGPT task. Configure an independent operatorToken if
   absent; without one, no observation is collected. No sink is required for
   this upgrade. Leave notificationSink omitted unless separately authorized.
3. Use authenticated status to confirm ledger ID, previous receipts, active
   subscriptions and unchanged refresh_before. Check /v1/operator/subscription-renewals
   with the operator credential. An empty array on migration is expected: no
   historical observation is fabricated. Do not send artificial refreshes to the
   real subscription merely to populate the table.
4. Read the operator route after a provider renewal (or before/after the known
   deadline), comparing with the earlier status. Record only data from this
   route and the corresponding status. For deployment backup/readiness and
   rollback see cloudflare.md.

CLI (private config, exact authorized origin, never print the token):

```sh
AGENT_KNOCK_URL=https://YOUR_TEST_WORKER node scripts/relayctl.mjs --operator subscription-renewals
```

## Ownership check

On v0.14.0 only an authorized read-only database inspection can confirm the scope directly. Query just agent, name, auth_scope, acceptance_seq, active and expires_at from subscriptions. After the patch use GET /v1/operator/subscription-ownership or `node scripts/relayctl.mjs --operator subscription-ownership` with the authorized test origin. Compare both events with prior deadlines. A null sequence means legacy ordering. If duplicate active legacy rows exist, investigate before changing enrollment. The endpoint returns only the selected row per agent/event. Never export URLs, secret material or raw rows.

A capability blocked by a current full enrollment also receives HTTP 429 with the remaining lifetime and conflict_kind full_owner. Its diagnostic reason is subscription_full_owner. The existing owner retains the enrollment. A different URL uses different_url. A concurrent commit still returns a one-second hint.

## Meaning of fields

The dedicated endpoint returns `{"renewals":[]}` or latest accepted records
per configured agent and event. The existing diagnostic endpoint remains
unchanged. Fields:

- agent, event, accepted_at, refresh_before.
- previous_active: stored prior active flag at commit, not an expiry test. A refresh admitted before a 410 can have known_refresh=true and previous_active=false.
- same_credential_epoch: previous identity and authentication provenance matched.
- previous_existed: a previous subscription row for that agent/event was present.
- same_url and same_secret: booleans comparing the immediate previous row at
  accepted commit, null if absent; values, paths, queries, hashes and signing
  secrets are not copied into this table.
- known_refresh: the request used the protected same-secret admission bucket.
- used_expiry_grace: that admission was via the 24-hour expired-subscription
  grace at admission time. A secret-rotating refresh uses the ordinary bucket.
- delta_ms: acceptance timestamp minus the previous expiry; negative means
  before expiry, positive means after expiry; null if no prior row.
- requested_ttl_ms: original accepted request TTL or null for the default.
  Effective TTL is capped at seven days; challenge time can reduce the difference
  between accepted_at and refresh_before.

The comparison happens at successful commit; lane selection happens at admission
before the network challenge. Another accepted enrollment fences the in-flight challenge and returns HTTP 429 / JSON-RPC -32029, Retry-After 1. An early change to a different live callback URL returns the same retryable class with Retry-After equal to remaining seconds rounded up, plus error.data.refresh_before and conflict_kind; it does not proactively replace an active endpoint. Whether the provider retries is not known. The admission prior row ID is retained in memory for comparison at commit, including same-row 410 or unsubscribe; old records without acceptance sequence still cannot establish exact historical order. Explicit unsubscribe during an already in-flight verified refresh can be superseded by that refresh; unsubscribe again after the challenge if revocation is intended.

Failures (invalid secret, conflict, denied grants, challenge failure, rate
limit) do not overwrite the last accepted observation. One row per configured
agent/event is retained indefinitely while that identity remains configured.
Removing an identity from config and reopening the ledger prunes its records.
No operator token means no new observations. Ordinarily there is no reason
to export these records outside the operator's private environment.

If refresh_before changes without an observation, do not infer same_secret.
If it does not change, inspect aggregated failures and the provider's task
state. The observation proves only an accepted registration, not delivery or
a guarantee the provider will renew next time.

## Evidence boundary

v0.6 and v0.7 actual receiver round trips and v0.8–v0.10 provider subscription
preservation have been reported by the independent reviewer. The v0.11 route
is locally verified against signed simulated callbacks and upgrades from the
exact v0.10 source on Node and real workerd. The independent reviewer confirmed v0.11–v0.13 live upgrades, unchanged subscription deadlines, and the operator route. The reviewer also confirmed v0.14.0 deployment. No v0.14.1 deployment or December 28 renewal is claimed. The v0.14 race and retryable wire regressions are local only.

For a separately authorized later round trip, work leases are 30–900 seconds (default 300); renew before half the lease elapsed or release at a safe checkpoint. No synthetic work is needed for the renewal-only observation.
