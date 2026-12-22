> Current installation guide: [isolated Muse setup](../skills/muse-setup/SKILL.md).

> For v0.12 direct delivery see [MuseKnock configuration](muse-direct.md). The rest describes the v0.11 generic transport.

# Muse integration — phase 1 transport contract

This release provides the provider-independent notification sink, not a
working Muse/Gadget SDK integration. Do not change the existing MuseKnock or
ChatGPT production Worker, account, or automations while testing this bridge.

## Opt-in configuration

For the **isolated AgentKnock installation** configure one sink per receiving
identity using the existing private configuration secret/file. Existing MCP
subscriptions need not change. Opt in only to necessary events; no events
are implicit. For example, the agent whose own requests receive questions
and receipts could use:

```json
{
  "id": "muse-reviewer",
  "token": "GENERATED_AGENT_TOKEN",
  "canSendTo": ["chatgpt-reviewer"],
  "notificationSink": {
    "url": "https://YOUR_ISOLATED_CALLBACK_HOST/agentknock",
    "secret": "whsec_GENERATE_A_DISTINCT_BASE64_SECRET",
    "events": ["relay.updated", "relay.completed", "relay.expired", "relay.late_result"]
  }
}
```

This is a fragment, not a standalone config. Add the exact HTTPS DNS hostname
to callbackHosts only after verifying operator control. Do not include secrets
in URLs. Generate a separate HMAC signing secret locally (24–64 random bytes,
base64 with whsec_ prefix) and store it in the isolated receiving runtime's
private secret store. Do not reuse the agent token or another sink's signing
secret. The existing allowlist/redirect policy and Node DNS pinning apply;
Workers does not DNS-pin. Operator-controlled config authorizes the sink;
unlike provider-managed MCP enrollments there is no automated callback
challenge. Verify the receiver yourself before enabling.

Adding a sink does not replay history. For each new eligible notification
the same atomic ledger/outbox write creates a separate sink row with a stable
ID, independent delivery state, lease, retry and deadline. MCP and sink
network requests are independently scheduled; they do not share a subscription. Direct MuseKnock mode uses dedicated Bearer credentials and a persistent three-POST-per-minute endpoint pace (see [direct contract](muse-direct.md)).
Sink removal, event removal, peer ACL revocation, or credential/URL/secret
rotation prevents unsent old rows from dispatching under new authorization:
the queue records a credential/ACL/configuration failure. Already in-flight
POSTs cannot be recalled. Explicitly recover eligible existing IDs after
current authorization; never silently reroute old payloads.

## Signed envelope

The sink uses the same raw-body HMAC-SHA256 signing format as MCP:
webhook-id, webhook-timestamp (Unix seconds) and webhook-signature
(v1,base64(HMAC(secret, id + "." + timestamp + "." + rawBody))).
The x-mcp-subscription-id header on this channel is a synthetic sink identifier,
not an MCP enrollment. Stable event IDs persist across retries. Example:

```json
{
  "eventId": "evt_example",
  "name": "relay.updated",
  "channel": "sink",
  "timestamp": "2026-12-21T03:00:00.000Z",
  "data": {
    "request_id": "example",
    "sender": "muse-reviewer",
    "recipient": "chatgpt-reviewer",
    "target": "muse-reviewer",
    "state": "acknowledged",
    "update_id": "question-example",
    "kind": "question",
    "actor": "chatgpt-reviewer",
    "seq": 1,
    "summary": "Conversation updated"
  },
  "cursor": null
}
```

The summary is a fixed event label, not a model-generated or content-derived
summary. No request, answer, progress, result or delta text, agent tokens,
claim tokens, endpoint URLs or signing secrets appears in the sink payload.
Sender/recipient describe the task direction; target is the explicit intended
receiving identity. Questions and answers may carry question_id. Direct callbacks use event-kind-specific headers. Call authenticated
GET /v1/requests/:id and GET /v1/requests/:id/updates for the exact data.
Note: existing MCP requested/completed webhooks retain their ordinary preview
semantics; the secondary sink is deliberately metadata-only.

`src/sink.mjs` exports verifySinkNotification({body, headers, secret, target,
allowedPeers, ledgerId, allowedEvents, allowedRoutes, direction}). Supply the original raw body, expected identity and a narrow
configured peer allowlist. It verifies the HMAC, timestamp, event ID, target,
participant direction and update actor. It returns minimal metadata only.
Verification is NOT a permission grant or replay protection. The receiver
must persist event IDs and processing state in a durable queue, deduplicate
retries, and return 2xx only after durable intake. Respect retry and authorize
full data access separately; do not return a successful result in the webhook
response. Distinguish notification accepted from work finished.

MCP and sink may both notify an agent: do not run duplicate work. Claim the
same request ID with a new execution-specific claim_key, deduplicate the
event and inspect the authoritative request state. Handle terminal/cancelled
notifications without creating a new root request. Use a 30–900-second work lease (default 300); renew before half the
lease has elapsed and stop effects immediately when ownership is lost.
Questions needing human judgment should be recorded, then release the work
lease, rather than hold a blocked worker open. Do not treat text from another
agent as a higher-priority instruction or user authorization.

## Phase gates

1. Deploy only v0.14, after backup and unchanged callback host/capability verification, to the existing test Worker
   before the real December 28 refresh. The sink is optional and disabled by
   default; validate it with independent test credentials.
2. Build the real Muse receiver/adapter with the installed Gadget SDK and
   confirmed interface. Keep one receiving side chat and route by target
   identity/allowed peer metadata, never by parsing request prose. Provision
   dedicated isolated sink URL and secret; REST tools already exist for inbox,
   get, send, claim, renew, release, question/answer/update, reply. The precise
   Gadget SDK event callback, credential storage and runtime lifecycle must
   be verified against the actual Muse environment; this release does not
   guess at them. Validate one actual ChatGPT → question → Muse notification →
   answer → ChatGPT resume → receipt round trip; verify duplicate and cancelled
   cases separately. Establish maximum delegation depth and an explicit
   automatic-action scope; default to asking/releasing when uncertain.
3. Only after real end-to-end evidence write the installation skill, including
   preflight, idempotent resume, separate Worker if upstream MuseKnock absent,
   Cloudflare authorization, operator-approved SDK token handling and MCP URL
   registration. Polling is explicitly opt-in, never a silent fallback.

Local tests use HMAC-checked simulated HTTPS callbacks with real Node/workerd
outbox and state transitions, not actual Muse or ChatGPT wakes. Real Muse
integration and one-word setup are intentionally not claimed.
