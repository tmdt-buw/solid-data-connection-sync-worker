import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StreamStore, streamKey } from '../src/streamStore.js';
import { saveStreamSegment, streamIndexUrl } from '../src/streamStorage.js';
const secret = 'stream-test-encryption-key-at-least-32-characters',
  webId = 'https://pod.example/alice/profile/card#me';
test('encrypted frames survive restart and only acknowledged segments advance the cursor', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-store-'));
  t.after(() => fs.rmSync(dir, {
    recursive: true,
    force: true
  }));
  const file = path.join(dir, 'streams.sqlite');
  const key = streamKey(webId, 'one');
  let store = new StreamStore(file, secret);
  store.set(key, {
    webId,
    id: 'one',
    indexUrl: 'https://pod.example/alice/connections/a.json.stream.json',
    sourceKey: 'source',
    format: 'sse',
    contentType: 'text/event-stream'
  });
  const raw = Buffer.from('id: 7\ndata: secret measurement\n\n');
  store.append(key, {
    raw,
    events: 1,
    lastEventId: '7'
  });
  store.db.close();
  assert(!fs.readFileSync(file).includes(Buffer.from('secret measurement')));
  store = new StreamStore(file, secret);
  const segment = store.rotate(key);
  assert.deepEqual(Buffer.from(segment.raw, 'base64'), raw);
  assert.equal(store.get(key).lastEventId, undefined);
  store.db.close();
  store = new StreamStore(file, secret);
  assert.equal(store.pending(key).length, 1);
  store.ack(segment);
  assert.equal(store.get(key).lastEventId, '7');
  assert.equal(store.pending(key).length, 0);
  store.db.close();
});
test('Pod writes are idempotent after a crash between upload and acknowledgment', async () => {
  const files = new Map();
  let version = 0;
  const fetch = async (url, options = {}) => {
    if (options.method === 'PUT') {
      if (options.headers['If-None-Match'] === '*' && files.has(url)) return new Response(null, {
        status: 412
      });
      if (options.headers['If-Match'] && options.headers['If-Match'] !== `"${version}"`) return new Response(null, {
        status: 412
      });
      files.set(url, options.body);
      version++;
      return new Response(null, {
        status: 201
      });
    }
    return files.has(url) ? new Response(files.get(url), {
      headers: {
        etag: `"${version}"`
      }
    }) : new Response(null, {
      status: 404
    });
  };
  const segment = {
    id: 'unique-segment',
    indexUrl: 'https://pod.example/alice/connections/index.json.stream.json',
    raw: Buffer.from('{"x":1}\n').toString('base64'),
    bytes: 8,
    events: 1,
    format: 'ndjson',
    contentType: 'application/x-ndjson',
    start: '2026-10-20T00:00:00Z',
    end: '2026-10-20T00:00:01Z',
    reason: 'interval'
  };
  await saveStreamSegment(fetch, segment);
  await saveStreamSegment(fetch, segment);
  assert.equal(JSON.parse(files.get(segment.indexUrl)).entries.length, 1);
  assert.equal(files.size, 2);
});
test('stream indexes are distinct and cannot overwrite arbitrary Pod files', () => {
  const value = streamIndexUrl(webId, {
    id: 'one',
    storageDocumentUrl: 'https://pod.example/alice/connections/old.json'
  });
  assert(value.endsWith('old.json.stream.json'));
  for (const url of ['https://pod.example/bob/connections/a.json', 'https://pod.example/alice/catalog.json', 'https://pod.example/alice/connections/a.json?x=1']) assert.throws(() => streamIndexUrl(webId, {
    id: 'one',
    storageDocumentUrl: url
  }));
});
test('an event without an ID inherits the newest pending cursor rather than the old committed cursor', () => {
  const store = new StreamStore(':memory:', secret),
    key = streamKey(webId, 'cursor');
  try {
    store.set(key, {
      webId,
      id: 'cursor',
      sourceKey: 'one',
      lastEventId: '1',
      format: 'sse'
    });
    store.append(key, {
      raw: Buffer.from('id: 2\ndata: first\n\n'),
      lastEventId: '2',
      events: 1
    });
    const first = store.rotate(key);
    store.append(key, {
      raw: Buffer.from('data: second\n\n'),
      events: 1
    });
    const second = store.rotate(key);
    assert.equal(second.lastEventId, '2');
    store.ack(first);
    store.ack(second);
    assert.equal(store.get(key).lastEventId, '2');
  } finally {
    store.db.close();
  }
});
