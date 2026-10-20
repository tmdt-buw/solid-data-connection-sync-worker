import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamParser } from '../src/streamParser.js';
import { streamOptions, isStreamConnection } from '../src/streamOptions.js';
const bytewise = (parser, raw) => [...raw].flatMap(byte => parser.push(Buffer.from([byte])));
test('SSE handles fragmented UTF-8, BOM, CRLF, multiline data, event IDs and retry', () => {
  const raw = Buffer.from('\uFEFF: heartbeat\r\nid: 42\r\nretry: 1500\r\ndata: Grüß\r\ndata: second\r\n\r\nid:\n\ndata: final\n\n');
  const frames = bytewise(new StreamParser('sse'), raw);
  assert.deepEqual(Buffer.concat(frames.map(f => f.raw)), raw);
  assert.equal(frames[0].preview, 'Grüß\nsecond');
  assert.equal(frames[0].lastEventId, '42');
  assert.equal(frames[0].retryMs, 1500);
  assert.equal(frames[1].lastEventId, '');
  assert.equal(frames[2].events, 1);
});
test('SSE ignores NUL IDs and does not dispatch incomplete events on disconnect', () => {
  const parser = new StreamParser('sse');
  const frames = parser.push(Buffer.from('id: a\0b\ndata: x\n\ndata: incomplete'));
  assert(!Object.hasOwn(frames[0], 'lastEventId'));
  assert.deepEqual(parser.finish(), []);
  assert.equal(parser.partialDiscarded, true);
});
test('NDJSON preserves separators, handles multiple messages per chunk and flags partial tails', () => {
  const raw = Buffer.from('{"name":"Wuppertal"}\r\n\n{"x":2}\n');
  const parser = new StreamParser('ndjson');
  const frames = bytewise(parser, raw);
  assert.deepEqual(Buffer.concat(frames.map(f => f.raw)), raw);
  assert.equal(frames.reduce((s, f) => s + f.events, 0), 2);
  assert.throws(() => new StreamParser('ndjson').push(Buffer.from('not json\n')), /Invalid NDJSON/);
  parser.push(Buffer.from('{"tail":'));
  parser.finish();
  assert(parser.partialDiscarded);
});
test('JSON sequences distinguish record separators from JSON newlines and scalar values', () => {
  const raw = Buffer.from('\x1e{\n "x": 1\n}\n\x1e42\n\x1etrue\n\x1e"a\\nb"\n');
  const parser = new StreamParser('json-seq');
  const frames = bytewise(parser, raw);
  assert.equal(frames.length, 4);
  assert.deepEqual(Buffer.concat(frames.map(f => f.raw)), raw);
  assert.throws(() => new StreamParser('json-seq').push(Buffer.from('\x1e123\x1e4\n')), /incomplete/);
});
test('raw mode retains arbitrary bytes and structured record limits are enforced', () => {
  const raw = Buffer.from([0, 128, 255, 10, 13, 30]);
  assert.deepEqual(Buffer.concat(bytewise(new StreamParser('raw'), raw).map(f => f.raw)), raw);
  for (const format of ['sse', 'ndjson', 'json-seq']) assert.throws(() => new StreamParser(format, {
    maxRecordBytes: 10
  }).push(Buffer.from((format === 'json-seq' ? '\x1e' : '') + 'x'.repeat(11))), /exceeds/);
});
test('stream interval inherits the running worker interval and legacy connections remain periodic', () => {
  assert(!isStreamConnection({
    options: {}
  }));
  assert(!isStreamConnection({
    options: {
      mode: 'periodic'
    }
  }));
  assert(isStreamConnection({
    options: {
      mode: 'stream'
    }
  }));
  assert.equal(streamOptions({
    options: {
      mode: 'stream'
    }
  }, 37).intervalMs, 37000);
  assert.equal(streamOptions({
    options: {
      streamIntervalSeconds: 20
    }
  }, 37).intervalMs, 20000);
  assert.throws(() => streamOptions({
    options: {
      streamIntervalSeconds: 1
    }
  }), /interval/);
  assert.throws(() => streamOptions({
    method: 'POST',
    options: {
      streamFormat: 'sse',
      readOnlyPost: true
    }
  }), /GET/);
});
