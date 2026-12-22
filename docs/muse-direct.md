# Direct MuseKnock delivery in v0.16

Use an isolated, paired MuseKnock Worker with one dedicated receiving chat. Check the [upstream custom webhook contract](https://github.com/Code-Hex/MuseKnock/blob/bd3e36081aa1ff5372550ea0bdf223e829e7b730/docs/operations.md) against the installed version. The following is a private config fragment. Replace placeholders locally, using separate secrets.

```json
{
  "callbackHosts": ["connectors.api.openai.com"],
  "sinkHosts": ["isolated-muse.example.org"],
  "routes": ["review", "support"],
  "agents": [
    {
      "id": "muse",
      "token": "GENERATED_MUSE_AGENT_TOKEN",
      "canSendTo": ["chatgpt"],
      "notificationSink": {
        "url": "https://isolated-muse.example.org/v1/hooks/custom",
        "secret": "whsec_DISTINCT_BASE64_SIGNING_SECRET",
        "museKnockToken": "PRIVATE_HOOK_TOKEN",
        "events": ["relay.updated", "relay.completed", "relay.expired", "relay.late_result"]
      }
    },
    {"id": "chatgpt", "token": "GENERATED_CHATGPT_AGENT_TOKEN"}
  ]
}
```

Keep the actual operator token and any explicit grants in the real configuration. The example only allows Muse to initiate requests. Use an independent random HOOK_TOKEN of 32–256 Bearer characters. Set museKnockToken to that value. The direct endpoint requires its own allowlisted host outside callbackHosts. Generic v0.11 HMAC sinks can still use callbackHosts when sinkHosts is omitted. Configure separate lists for those too. Only the configured direct sink receives the Bearer header. The signing secret is still required. A custom MuseKnock webhook does not verify AgentKnock HMAC. Never trust forwarded JSON until authenticated ledger comparison. See [receiver skill](../skills/muse-relay/SKILL.md).

The stable event ID becomes Idempotency-Key initially. X-Event-Type replaces dots with underscores; updates use e.g. relay_updated_question. Direct sinks default to question, answer and blocked; optional `updateKinds` can include note and progress, or be empty. Generic HMAC sinks retain all update kinds by default. Direct POST attempts are limited to one per 20 seconds (three per minute) per endpoint across identities, persisted across restarts. Deadlines within two minutes come first; aged retries and fresh work share a class by original readiness/creation time. The due time does not reset on pacing. From v0.16.10 a valid Retry-After on a retryable response pauses the exact configured endpoint through the full indicated time, including across restart. A wait that does not fit before the attempted notice’s deadline fails that notice without early retry or a task receipt. The 20-second pacing still applies after the pause. An already in-flight request cannot be retracted. No scheduler can deliver thirty notifications within two minutes at this limit (at most six attempts before expiry if the first can start immediately). This is conservative relative to the upstream admission limit (10 new events/minute/source) and global delivery budget (3 attempts/minute). Other sources still share the upstream budget; no guarantee of delivery within its one-hour window.

A top-level UUIDv4 id with a recognized state and matching duplicate flag (202 false or 200 true) is stored as upstream_receipt_id. Non-UUID responses and IDs included literally in the configured sink credential are discarded; accepted responses with missing IDs have the fixed diagnostic error upstream_receipt_unrecognized. This shape was verified against the pinned upstream workerd handler during v0.15 and the operator confirmed UUID receipt storage on the isolated live v0.15 installation. The rest of the response is discarded. HTTP acceptance does not prove delivery.

**Confirmed replay:** first read MuseKnock get_delivery_status with the exact upstream receipt ID. Only after it reports expired or suppressed, the authorized participant may request a new epoch. Expired requires at least 60 minutes since the relay recorded acceptance; suppressed requires at least 60 seconds. Same configured sink and matching receipt required. At most three new replay epochs per delivery (four total idempotency keys including the original); retries of one command use the same unique replay key.

```sh
node scripts/relayctl.mjs AGENT replay-sink REQUEST_ID DELIVERY_ID RECEIPT_UUID expired UNIQUE_REPLAY_KEY
```

**Uncertain replay:** if a receipt is absent/unrecognized or the hook credential/URL/signing-secret or recipient identity epoch changed, only the intended target using its full identity credential may attest unknown after 70 minutes since accepted_at. Use the recorded UUID if present or the literal CLI argument none if absent. No other participant can force this fallback. Verify that no work is still in progress; this recovery may duplicate a notification already delivered by upstream.

```sh
node scripts/relayctl.mjs TARGET replay-sink REQUEST_ID DELIVERY_ID none unknown UNIQUE_REPLAY_KEY
```

Both paths remain subject to the delivery deadline, ACL, current target identity authentication, current sink configuration, update policy, recovery cooldown and budget. These are human attestations, not authenticated upstream status lookups. The ledger retains prior receipt and asserted state (empty internal receipt sentinel for missing ID), increments replay_epoch and uses a fresh stable eventId-rN key. The original event ID is unchanged. Acknowledgment is not completion. No automatic requeue. Deduplicate actual work by ledger/request ID, inspect authoritative state, and never repeat external effects solely because a notification was replayed. UUID format reduces exposure but cannot guarantee a malicious upstream will not encode data in an ID; treat it as opaque untrusted data.

At send time the optional route must match an exact configured lowercase label up to 32 characters. Unknown labels fail with 400. Absence retains ordinary identity delivery. The route is part of idempotency and is fixed on the request, carried on new notifications and read via relay_get. It does not select an arbitrary destination. Unknown or missing mappings at the receiving chat require manual triage. No child inherits routing implicitly.

For acceptance testing, send a harmless task from the isolated Muse identity. Confirm ChatGPT claims and asks a question, custom hook receives a receipt, the receiving chat checks the question in the ledger and answers, ChatGPT reacquires and replies, and the final AgentKnock receipt matches. Record each stage separately. Never use production tokens or existing chats for this test. The operator confirmed isolated live round trips on v0.15 and v0.16 on 2026-12-22; v0.16.1 has not been deployed or live-tested.

For per-recipient routing, optionally set an agent's `routes` to a subset of global routes (empty permits no explicit route). Omission permits all global labels. Exact retries of existing requests remain idempotent after removing a route. For a generic HMAC sink, pass `ledgerId`, `allowedEvents`, `allowedRoutes` and `direction` to the verifier when applicable; direct Muse delivery still requires authenticated ledger comparison.

On upgrading from pre-v0.13, explicitly include note and progress in updateKinds before enabling a previously configured direct sink if those queued kinds must remain eligible. The stricter default is enforced at dispatch; excluded rows fail visibly and can be manually recovered once the kind is explicitly authorized again.

AgentKnock v0.16.2 also has no real Muse/ChatGPT deployment or round-trip verification; see [v0.16.2 verification](verification-v162.md).
