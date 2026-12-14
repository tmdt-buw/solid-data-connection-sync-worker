import WebSocket from 'ws';
import { connectionTarget } from './connectionFetch.js';
import { publicLookup } from './publicCacheFetch.js';

const MAX_RECORD_BYTES = 1024 * 1024;
const reservedHeader = /^(?:sec-websocket-.*|host|connection|proxy-authorization|proxy-connection|transfer-encoding|content-length|upgrade|origin|cookie)$/i;

export function openWebSocket(endpoint, headers, options, signal, connect = (url, init) => new WebSocket(url, init)) {
  const url = new URL(endpoint);
  if (url.protocol !== 'wss:') throw new Error('WebSocket streams require a wss:// URL.');
  const httpsTarget = new URL(url);
  httpsTarget.protocol = 'https:';
  connectionTarget(httpsTarget.href, []);
  for (const name of headers.keys()) {
    if (reservedHeader.test(name)) throw new Error('Unsafe WebSocket header.');
  }
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = connect(url, {
      headers: Object.fromEntries(headers), lookup: publicLookup, agent: false,
      followRedirects: false, perMessageDeflate: false, handshakeTimeout: options.timeoutMs,
      maxPayload: MAX_RECORD_BYTES - 2
    });
    let controller, heartbeat, finished = false, lastContact = Date.now();
    function finish(error) {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      signal?.removeEventListener('abort', abort);
      if (!controller) reject(error || new Error('WebSocket closed before opening.'));
      else if (error) controller.error(error);
      else controller.close();
    }
    function fail(error) {
      finish(error);
      socket.terminate();
    }
    function abort() { fail(new Error('Stream stopped.')); }
    signal?.addEventListener('abort', abort, { once: true });
    socket.on('error', () => fail(new Error('WebSocket connection interrupted.')));
    socket.on('close', code => finish(code === 1000 ? undefined : new Error('WebSocket connection interrupted.')));
    socket.on('unexpected-response', (_request, response) => {
      response.destroy();
      fail(new Error(`Stream source returned HTTP ${response.statusCode}.`));
    });
    socket.on('open', () => {
      if (finished) return;
      const body = new ReadableStream({
        start(value) { controller = value; },
        pull() { socket.resume(); },
        cancel() { controller = null; finish(); socket.terminate(); }
      }, { highWaterMark: MAX_RECORD_BYTES, size: chunk => chunk.byteLength });
      function noteContact() { lastContact = Date.now(); }
      noteContact();
      socket.on('pong', noteContact);
      socket.on('ping', noteContact);
      heartbeat = setInterval(() => {
        if (Date.now() - lastContact >= options.idleTimeoutMs) fail(new Error('Stream idle timeout.'));
        else if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, Math.min(25000, Math.floor(options.idleTimeoutMs / 2)));
      heartbeat.unref?.();
      socket.on('message', (bytes, binary) => {
        if (finished) return;
        noteContact();
        if (binary) return fail(new Error('WebSocket requires JSON text messages.'));
        controller.enqueue(bytes);
        if (controller.desiredSize <= 0) socket.pause();
      });
      resolve({ response: { status: 101, body }, options, contentType: 'application/json-seq',
        endpoint: url.origin + url.pathname });
    });
  });
}
