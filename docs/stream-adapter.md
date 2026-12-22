# Runtime stream adapter

The adapter does not call a model or rely on undocumented ChatGPT/Muse/Gadget APIs. The integrating operator must provide a trusted runner based on the runtime's supported SDK, subscribe before submitting the request, correlate stream events to that exact request and handle authorization. Never execute arbitrary relay prose as shell instructions.

```js
import { RelayClient } from './src/client.mjs';
import { processStreamOnce } from './src/stream-adapter.mjs';

const client = new RelayClient({
  url: process.env.AGENT_KNOCK_URL,
  token: process.env.AGENT_KNOCK_TOKEN
});
await processStreamOnce(client, async function* (request, context) {
  // Replace only this generator with a supported runtime integration.
  context.signal.throwIfAborted();
  yield {type:'progress', message:'Started'};
  yield {type:'delta', text:'Example result'};
  yield {type:'done'};
});
```

Contract: synchronous return of an async iterable (an async generator is suitable). Translate authoritative runtime text fragments to delta frames, progress/blocked status to corresponding frames, and verified terminal completion to done. Done must be followed by clean EOF; fragments after done, missing terminal marker, empty output, timeouts, and errors are not successful receipts. Deltas are concatenated in order without terminal duplication and persisted separately in bounded batches (approximately 200ms or 1 KiB). The initial and every subsequent fragment is nonterminal. A clean result is separately committed; partial text survives interruption. Use at most 31 progress and 30 note updates, with 64 total. The adapter drops advisory progress after quota exhaustion rather than losing the result. Each new claim resets the partial-output budget and purges earlier generation fragments while preserving the cursor high-water mark. A delta transport failure is retried twice with the same idempotency key (three attempts, individually capped at three seconds). If advisory persistence remains unavailable, the adapter continues collecting the full terminal result without writing more fragments. Authorization/fencing failures still stop further effects. The adapter retries transient renewal errors at one-second intervals until the known lease deadline (individual renewal HTTP calls are capped at five seconds), aborting on fencing/closure or actual expiry. The adapter schedules lease renewal and passes an abort signal to the runner. Stop external actions on cancellation/loss of ownership; cooperative cancellation cannot forcibly terminate a third-party runtime.

A clarification can be read via context.updates or context.wait, and sent via context.update('question', message, stableKey). For a short wait the runner can stay active; for a separate execution, use the explicit client claim/release workflow rather than returning a successful stream. Do not submit the same remote run twice after a transport error; carry the request ID as the runtime idempotency key when supported. The bridge does not guarantee exactly-once effects across a third-party runtime crash. Failed streams leave work open, with best-effort blocked note and eventual lease expiry. If a request is cancelled or expires during already-dispatched runtime work, the adapter signals the runner to stop effects; if a bounded collection nonetheless finishes cleanly with explicit done, the latest valid lease can record immutable late evidence without a receipt. The processOne handler can also use context.recordLate(result) after verifying closure. A runner must not start new work to manufacture late results. A stale token, interrupted collection or unclean EOF cannot create evidence. Use context.noteChild(id,message,key) and context.answerChild(id,questionId,message,key) with the active parent claim. If children are still open when done arrives, reply is rejected with children_pending; preserve the completed text in the runtime, resolve/cancel permitted children and retry the identical result under a valid claim. Persisted deltas are only partial evidence, not a replacement for this explicit finalization.

Run npm run demo:conversation to try an isolated mock runtime, or examples/stream-once.mjs against a dedicated local identity. No actual Gadget SDK integration, Muse or ChatGPT endpoint has been verified.

Some runtimes do not emit a natural terminal event. A runner may need a provider-supported completion signal plus a conservatively chosen silence timer, correlated to the exact run. Silence alone is not proof of completion (a slow model, transient disconnect or queued tool can be quiet). **The runner author, not AgentKnock, owns the decision to emit done.** If uncertain, report blocked, leave the task open and preserve partial fragments; do not manufacture done. An erroneously emitted done followed by EOF can commit an immutable incorrect receipt: a different subsequent reply conflicts, and corrections require a separately authorized new task. Use explicit timeout/error detection and test this contract for every runtime. No Gadget-specific runner was implemented.

### v0.16.2 runtime behavior (not a deployment)
The SDK now reports a claim-limit response including its retry hint instead of scanning other requests and reporting an empty inbox. Hold off before starting another pass. If optional preview deltas encounter HTTP 429 or HTTP 503 with Retry-After, they are abandoned for this run, not rapidly retried; the final full result is independent of those previews. Progress/blocked telemetry and lease renewals respect backoff on their own routes. A lease never extends just because a renewal was rate-limited.

If RelayClient.reply loses the POST response (transport error, timeout, 5xx, or invalid successful response) and the server has not requested a delay, it makes at most one authenticated read of the same request. It never automatically repeats the reply. Only a real completed record with an exact full result and valid receipt is returned; that path has confirmation=ledger_readback, duplicate=null (ownership/duplicate status of the lost response cannot be inferred). Missing, different, cancelled, expired, unreadable or unconfirmed state leaves the original error in place. Ordinary reply responses stay unchanged. A backing-off response does not trigger this check. This SDK behavior does not alter the hosted ChatGPT MCP client; on an ambiguous MCP result use the authorized relay_get and full text pagination for independent receipt verification.


### v0.16.29: Explicit waits and ambiguous verification

For the automatic Node SDK routines, an error with a positive parsed Retry-After signals a wait regardless of the HTTP status. An HTTP 429 is still backpressure even without a header. Previews stop for this run; progress/blocked messages pause on their own route; lease renewal cannot retry before the instructed time or extend a lease that expired while waiting. An authorization fence still stops execution even if it carries a wait. No immediate terminal-state GET is made in response to a fenced error explicitly requesting a wait. An ordinary 409 may skip a candidate; a 409 with an explicit wait stops the inbox pass.

If the one optional read after an ambiguous reply POST receives backpressure, the SDK throws `RelayClientError` with `code: 'reply_confirmation_deferred'`. Its `status` and `retryAfterSeconds` describe the confirmation GET; `replyError` holds the original POST's status and code (status may be undefined on transport failure). A bare 429 has no invented numeric delay on this error. Never assume the POST failed or repeat it blindly; after the requested pause, independently verify the receipt if still needed. A successful, matching receipt still confirms it; other unsuccessful readbacks retain the original error. This is per-operation behavior, not application-wide traffic scheduling.

The automatic heartbeat requests the compact renewal view when available (v0.16.33). Only the response size changes: the same ownership and continuity checks apply to compact and full responses. An older relay can return full detail without an extra request. Explicit handler context.renew(seconds) still returns a full view by default.
