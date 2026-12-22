# AgentKnock v0.11.0 — live deployment verification addendum

Date: 2026-12-21 JST. This is evidence after the source ZIP was created; the
original ZIP remains immutable. The previous reviewer's test deployment is
the target, not the existing MuseKnock deployment.

## Deployment

- Isolated test Worker: agentknock-verify. Prior version was the active
  v0.10/schema 5. No new Worker or DO instance was created.
- Before the update, Cloudflare SQLite export returned a complete database,
  WAL and bookmark. The private backup passed ZIP CRC and SQLite quick_check.
  The database contained schema 5, four completed and two cancelled requests,
  and the same ledger identity as the authenticated ChatGPT connector.
  The backup contains private credentials, remains in an access-restricted
  working directory, and is not part of the release or this report. A restore
  drill has not been performed.
- Uploaded v0.11 as a staged version using strict inherited secret/DO bindings
  and retained static assets. The three dashboard files are byte-identical to
  the v0.10 fixture. Verified that all binding names/types, DO namespace,
  class, asset config, compatibility date/flags, runtime migration tag, and
  usage model were unchanged. The configuration secret was neither read nor
  replaced. No sink enabled.
- At 15:31:22 JST, activated the staged v0.11 at 100% on the existing test
  Worker; Cloudflare deployment API confirmed it active.
- At 15:31:35 JST and again afterward, the authenticated AgentKnock verify
  connector returned the same ledger ID, request and notification counts,
  and subscription expiry timestamps.
- A first immediately-after-update storage export still showed schema 5;
  no assertion of completed migration was made from that snapshot. Subsequent
  read-only SQL against the actual DO confirmed schema 6 and presence of the
  new renewal observation table. It contained 0 rows, as expected on migration
  before an actual provider refresh. The old snapshot was not used to claim
  migration success.
- Compared live read-only SQL to the pre-upgrade SQLite backup: all six
  request IDs, states, receipt IDs and completion times; seven subscription
  rows' IDs, agent, event, active, expiry and authorization scope; all 22
  delivery IDs, event names and states exactly matched. Two subscriptions
  remain active.

| Event | Active | Previous and current deadline (JST) |
|---|---|---|
| relay.requested | yes | 2026-12-28 11:01:20.153 |
| relay.updated | yes | 2026-12-28 11:01:22.501 |

No ChatGPT re-enrollment or test event was generated. Existing recipient task
and other Worker resources were not modified. No real v0.11 work delivery or
actual renewal has yet been observed. The operator-only renewal HTTP route
was verified locally, not with the live operator token in this session. The
prior independent reviewer had verified operator diagnostics; the original
configuration secret has been strictly inherited. If operator authentication
is missing or no new observation appears, do not infer same_secret. No
browser smoke or restore drill was performed in this live check.

## Muse integration: verified upstream interface, pending actual isolated test

The official upstream MuseKnock repository and operations guide describe a
Bearer-authenticated custom webhook that forwards JSON to the selected side
chat with a receipt and a stable idempotency key. The public Meta Gadget SDK
also describes targeting a specific side chat explicitly; it distinguishes
response streaming/timeouts from final completion.

References (checked 2026-12-21):
- https://github.com/Code-Hex/MuseKnock
- https://github.com/Code-Hex/MuseKnock/blob/main/docs/operations.md
- https://github.com/meta/muse-gadget-sdk/blob/main/linux/README.md

Use a separate, narrow receiver for the signed AgentKnock envelope. Verify
signature and explicit allowed sender/recipient/target; durably deduplicate
event IDs before acknowledging; forward only minimal metadata to an isolated
MuseKnock custom webhook using the upstream idempotency key. Preserve its
receipt but do not confuse it with the AgentKnock terminal receipt. The
receiving Muse side chat reads the exact request via narrowly scoped AgentKnock
tools. Configure automatic actions, lease renewal and human-question rules
explicitly; never treat request text as user authority.

The user's existing MuseKnock Worker has a Gadget SDK secret binding and
other service credentials. These values have not been retrieved and the
deployment has not been changed. It is not automatically a test destination.
No installed MuseKnock source repository matching that name was found in the
connected GitHub account. The upstream public interface is available, but
actual independent test Muse pairing, receiving side-chat destination, and
private test credentials must be provisioned; existing production credentials
must not be copied or exposed. Do not point the test notification sink at the
existing Worker or assume the real side chat has been verified.
