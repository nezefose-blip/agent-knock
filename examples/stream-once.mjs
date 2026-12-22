import { RelayClient } from '../src/client.mjs';
import { processStreamOnce } from '../src/stream-adapter.mjs';

// A mock stream only. Replace with your own authorized runtime adapter.
// Never execute request prose as a command. Supply a dedicated recipient token.
const client = new RelayClient({
  url: process.env.AGENT_KNOCK_URL ?? 'http://127.0.0.1:8787',
  token: process.env.AGENT_KNOCK_TOKEN
});
const result = await processStreamOnce(client, async function* (request, { signal }) {
  signal.throwIfAborted();
  yield { type: 'progress', message: 'Started mock streaming adapter.' };
  yield { type: 'delta', text: 'Mock result: ' };
  yield { type: 'delta', text: String(request.message.length) + ' UTF-16 code units. No real model invoked.' };
  yield { type: 'done' };
});
console.log(result ? JSON.stringify({ id: result.request.id, receipt_id: result.request.receipt_id }) : 'No claimable work.');
