import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openWebSocket } from '../src/webSocketTransport.js';
import { streamOptions } from '../src/streamOptions.js';
import { StreamParser } from '../src/streamParser.js';
import { sealSourceSecret, openSourceSecret } from '../src/connectionSecrets.js';

const url = 'wss://example.org/readings/socket';
const options = streamOptions({ endpoint: url, options: { mode: 'stream', streamFormat: 'websocket-json' } });
test('the upgrade delivers distinct complete JSON messages and cancels the subscription', async () => {
  const socket = Object.assign(new EventEmitter(), { resume() {}, pause() {}, terminate() { this.terminated = true; } });
  const connection = openWebSocket(url, new Headers(), options, undefined, (_url, init) => {
    assert.equal(init.followRedirects, false);
    assert.equal(typeof init.lookup, 'function');
    return socket;
  });
  socket.emit('open');
  const { response } = await connection;
  assert.equal(response.status,101);
  const reader = response.body.getReader(), parser = new StreamParser(options.format);
  for (const json of ['[\n {"count":12345678901234567890}\n]', '{"count":1}']) {
    socket.emit('message', Buffer.from(json), false);
    const [frame] = parser.push((await reader.read()).value);
    assert.equal(frame.events,1);
    assert.equal(frame.raw.toString(),'\x1e'+json+'\n');
  }
  await reader.cancel();
  assert.equal(socket.terminated,true);
});
test('the JSON subscription rejects malformed messages and incompatible settings', () => {
  assert.throws(() => new StreamParser(options.format).push(Buffer.from('incomplete')), /JSON text/);
  assert.throws(() => streamOptions({endpoint: 'https://example.org', options: {streamFormat:'websocket-json'}}), /wss/);
  assert.throws(() => streamOptions({endpoint:url, method:'POST', options:{streamFormat:'websocket-json'}}), /GET/);
});
test('a saved source credential is scoped to the original URL and connection', () => {
  process.env.WORKER_DB_SECRET = 'test key '.repeat(5);
  const encrypted = sealSourceSecret('test-only','person','station',url);
  assert.equal(openSourceSecret(encrypted,'person','station',url),'test-only');
  assert.throws(() => openSourceSecret(encrypted,'person','station',url+'/other'));
  assert.throws(() => openSourceSecret(encrypted,'person','other',url));
});
