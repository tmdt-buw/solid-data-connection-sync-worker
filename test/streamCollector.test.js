import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { StreamCollector } from '../src/streamCollector.js';
import { StreamStore, streamKey } from '../src/streamStore.js';
import { streamingFetch } from '../src/streamTransport.js';
import { previewStream } from '../src/streamPreview.js';
import { StreamSupervisor } from '../src/streamSupervisor.js';
const webId = 'https://pod.example/alice/profile/card#me',
  secret = 'a-long-stream-test-encryption-secret-at-least-32';
async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Condition timed out');
    await sleep(10);
  }
}
async function server(t, handler) {
  const httpServer = http.createServer(handler);
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    httpServer.closeAllConnections();
    httpServer.close();
  });
  const url = 'http://127.0.0.1:' + httpServer.address().port;
  process.env.WORKER_ALLOWED_INTERNAL_ORIGINS = JSON.stringify([url]);
  t.after(() => delete process.env.WORKER_ALLOWED_INTERNAL_ORIGINS);
  return url;
}
test('SSE interval flush keeps the connection open; restart sends the committed Last-Event-ID', async t => {
  const calls = [];
  const endpoint = await server(t, (req, res) => {
    calls.push(req.headers);
    res.writeHead(200, {
      'content-type': 'text/event-stream'
    });
    res.write(`id: ${calls.length}\ndata: value\n\n`);
  });
  const store = new StreamStore(':memory:', secret);
  t.after(() => store.db.close());
  const written = [];
  const connection = {
    id: 'one',
    endpoint,
    options: {
      mode: 'stream',
      streamFormat: 'sse',
      streamIntervalSeconds: 10
    }
  };
  const args = {
    key: streamKey(webId, 'one'),
    webId,
    connection,
    indexUrl: 'https://pod.example/alice/connections/test/a.json.stream.json',
    store,
    write: async s => written.push(s),
    timerMs: 35
  };
  let collector = new StreamCollector(args).start();
  await until(() => written.length === 1);
  assert.equal(calls.length, 1);
  assert.equal(store.get(args.key).status, 'connected');
  await collector.stop();
  collector = new StreamCollector(args).start();
  await until(() => written.length === 2);
  assert.equal(calls[1]['last-event-id'], '1');
  await collector.stop();
  assert.equal(store.get(args.key).lastEventId, '2');
});
test('failed Pod uploads retain encrypted pending data and replay it before opening another source', async t => {
  let connections = 0;
  const endpoint = await server(t, (_req, res) => {
    connections++;
    res.writeHead(200, {
      'content-type': 'application/x-ndjson'
    });
    res.write('{"value":1}\n');
  });
  const store = new StreamStore(':memory:', secret);
  t.after(() => store.db.close());
  const key = streamKey(webId, 'two');
  const args = {
    key,
    webId,
    connection: {
      id: 'two',
      endpoint,
      options: {
        mode: 'stream',
        streamFormat: 'ndjson'
      }
    },
    indexUrl: 'https://pod.example/alice/connections/b.json.stream.json',
    store,
    timerMs: 20
  };
  let collector = new StreamCollector({
    ...args,
    write: async () => {
      throw new Error('Pod offline');
    }
  }).start();
  await until(() => store.pending(key).length === 1);
  await collector.stop();
  assert.equal(store.pending(key).length, 1);
  const written = [];
  collector = new StreamCollector({
    ...args,
    write: async segment => {
      if (!written.length) assert.equal(connections, 1);
      written.push(segment);
    }
  }).start();
  await until(() => connections === 2);
  await collector.stop();
  assert(written.length >= 1);
  assert.equal(store.pending(key).length, 0);
});
test('SSE 204 ends collection and a bounded preview never writes to a Pod', async t => {
  const endpoint = await server(t, (_req, res) => {
    res.writeHead(204);
    res.end();
  });
  const result = await previewStream({
    endpoint,
    options: {
      mode: 'stream',
      streamFormat: 'sse'
    }
  });
  assert(result.ended);
  const store = new StreamStore(':memory:', secret);
  t.after(() => store.db.close());
  let writes = 0;
  const key = streamKey(webId, 'end');
  const collector = new StreamCollector({
    key,
    webId,
    connection: {
      id: 'end',
      endpoint,
      options: {
        mode: 'stream'
      }
    },
    indexUrl: 'https://pod.example/alice/connections/end.json.stream.json',
    store,
    write: async () => writes++
  }).start();
  await until(() => collector.done);
  assert.equal(store.get(key).status, 'ended');
  assert.equal(writes, 0);
});
test('stream preview closes a live connection after its short observation window', async t => {
  let closed = false;
  const endpoint = await server(t, (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream'
    });
    res.write('data: preview\n\n');
    req.on('close', () => closed = true);
  });
  const result = await previewStream({
    endpoint,
    options: {
      mode: 'stream'
    }
  }, {
    durationMs: 50
  });
  assert.equal(result.events, 1);
  assert.match(result.preview, /preview/);
  await until(() => closed);
});
test('stream transport rejects unapproved internal endpoints and supports explicit operator exceptions', async t => {
  assert.throws(() => streamingFetch('http://127.0.0.1:80/'), /target/);
  const endpoint = await server(t, (_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream'
    });
    res.end(Buffer.from([0, 255, 128]));
  });
  const response = await streamingFetch(endpoint);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0, 255, 128]));
});
test('supervisor never launches periodic or paused connections and stops a removed stream', async () => {
  const store = new StreamStore(':memory:', secret);
  let rows = [{
    id: 'old',
    options: {}
  }, {
    id: 'paused',
    options: {
      mode: 'stream',
      enabled: false
    }
  }, {
    id: 'active',
    endpoint: 'https://example.org/events',
    options: {
      mode: 'stream'
    }
  }];
  let started = 0,
    stopped = 0;
  class Collector {
    constructor(args) {
      this.args = args;
    }
    start() {
      started++;
      return this;
    }
    async stop() {
      stopped++;
    }
  }
  const participant = {
    webId,
    enabled: true
  };
  const supervisor = new StreamSupervisor({
    participants: {
      getParticipant: () => participant,
      listParticipants: () => [participant]
    },
    authManager: {
      withFetch: (_p, action) => action(() => {})
    },
    store,
    load: async () => rows,
    Collector
  });
  await supervisor.reconcileOne(webId);
  assert.equal(started, 1);
  await supervisor.reconcileOne(webId);
  assert.equal(started, 1);
  rows = [];
  await supervisor.reconcileOne(webId);
  assert.equal(stopped, 1);
  assert.equal(supervisor.jobs.size, 0);
  await supervisor.stop();
  store.db.close();
});
test('a malformed following record cannot discard a completed record in the same network chunk', async t => {
  const endpoint = await server(t, (_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/x-ndjson'
    });
    res.write('{"ok":1}\ninvalid\n');
  });
  const store = new StreamStore(':memory:', secret),
    written = [];
  t.after(() => store.db.close());
  const key = streamKey(webId, 'valid-prefix');
  const collector = new StreamCollector({
    key,
    webId,
    connection: {
      id: 'valid-prefix',
      endpoint,
      options: {
        mode: 'stream',
        streamFormat: 'ndjson'
      }
    },
    indexUrl: 'https://pod.example/alice/connections/test/a.json.stream.json',
    store,
    write: async s => written.push(s)
  }).start();
  await until(() => written.length === 1);
  await collector.stop();
  assert.equal(Buffer.from(written[0].raw, 'base64').toString(), '{"ok":1}\n');
  assert.equal(store.get(key).possibleGap, true);
});
test('Unicode SSE event IDs are reconnected using their original UTF-8 bytes', async t => {
  const requests = [];
  const endpoint = await server(t, (req, res) => {
    requests.push(req.headers);
    res.writeHead(200, {
      'content-type': 'text/event-stream'
    });
    res.write('id: 温度-7\ndata: sample\n\n');
  });
  const store = new StreamStore(':memory:', secret),
    written = [];
  t.after(() => store.db.close());
  const args = {
    key: streamKey(webId, 'unicode'),
    webId,
    connection: {
      id: 'unicode',
      endpoint,
      options: {
        mode: 'stream'
      }
    },
    indexUrl: 'https://pod.example/alice/connections/test/a.json.stream.json',
    store,
    write: async s => written.push(s),
    timerMs: 25
  };
  let collector = new StreamCollector(args).start();
  await until(() => written.length === 1);
  await collector.stop();
  collector = new StreamCollector(args).start();
  await until(() => requests.length === 2);
  await collector.stop();
  assert.equal(Buffer.from(requests[1]['last-event-id'], 'latin1').toString('utf8'), '温度-7');
});
for (const [format, type, body] of [['ndjson', 'application/x-ndjson', Buffer.from('{"temperature":17}\n')], ['json-seq', 'application/json-seq', Buffer.from('\x1e{\n"temperature":17\n}\n')], ['raw', 'application/octet-stream', Buffer.from([0, 255, 128, 10])]]) {
  test(`${format} is stored unchanged at an interval without reopening the HTTP source`, async t => {
    let calls = 0;
    const endpoint = await server(t, (_req, res) => {
      calls++;
      res.writeHead(200, {
        'content-type': type
      });
      res.write(body);
    });
    const store = new StreamStore(':memory:', secret),
      written = [];
    t.after(() => store.db.close());
    const collector = new StreamCollector({
      key: streamKey(webId, format),
      webId,
      connection: {
        id: format,
        endpoint,
        options: {
          mode: 'stream',
          streamFormat: format
        }
      },
      indexUrl: 'https://pod.example/alice/connections/test/a.json.stream.json',
      store,
      write: async s => written.push(s),
      timerMs: 25
    }).start();
    await until(() => written.length === 1);
    assert.equal(calls, 1);
    assert.deepEqual(Buffer.from(written[0].raw, 'base64'), body);
    await collector.stop();
  });
}

test('changing the source identity resets the SSE cursor even when the endpoint stays the same',async()=>{
 const store=new StreamStore(':memory:',secret),seen=[];const args={key:streamKey(webId,'identity'),webId,indexUrl:'https://pod.example/alice/connections/test/a.json.stream.json',store,write:async()=>{},open:async(_c,opts)=>{seen.push(opts.lastEventId);return {ended:true};}};
 const connection={id:'identity',endpoint:'https://api.example/events',authType:'basic',authSecret:'synthetic',options:{mode:'stream',username:'alice'}};
 try{
  const first=new StreamCollector({...args,connection}).start();await first.promise;store.set(args.key,{lastEventId:'old-tenant-77'});
  const second=new StreamCollector({...args,connection:{...connection,options:{...connection.options,username:'bob'}}}).start();await second.promise;assert.deepEqual(seen,['','']);
 }finally{store.db.close();}
});
