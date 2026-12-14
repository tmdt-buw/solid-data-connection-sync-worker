import http from 'node:http';
import { openWebSocket } from './webSocketTransport.js';
import https from 'node:https';
import { Readable } from 'node:stream';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { connectionTarget } from './connectionFetch.js';
import { publicLookup } from './publicCacheFetch.js';
import { buildRequestHeaders, requestPage } from './restApi.js';
import { streamOptions } from './streamOptions.js';
const forbidden = new Set(['host', 'connection', 'proxy-authorization', 'proxy-connection', 'transfer-encoding', 'content-length', 'upgrade']);
export function streamingFetch(value, {
  method = 'GET',
  headers = {},
  body,
  signal,
  timeoutMs = 20000,
  idleTimeoutMs = 300000,
  internalOrigins = JSON.parse(process.env.WORKER_ALLOWED_INTERNAL_ORIGINS || '[]')
} = {}) {
  const {
    url,
    internal
  } = connectionTarget(value, internalOrigins);
  if (!['GET', 'POST'].includes(method)) throw new Error('Unsupported stream request method.');
  const clean = new Headers(headers);
  for (const name of clean.keys()) if (forbidden.has(name)) throw new Error('Unsafe stream header.');
  clean.set('Accept-Encoding', 'identity');
  return new Promise((resolve, reject) => {
    let stream;
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method,
      headers: Object.fromEntries(clean),
      signal,
      agent: false,
      ...(internal ? {} : {
        lookup: publicLookup
      })
    }, res => {
      clearTimeout(timer);
      const encoding = String(res.headers['content-encoding'] || 'identity').toLowerCase();
      const decoder = {
        gzip: createGunzip,
        deflate: createInflate,
        br: createBrotliDecompress
      }[encoding];
      if (encoding !== 'identity' && !decoder) {
        res.destroy();
        req.destroy();
        reject(new Error('Unsupported stream content encoding.'));
        return;
      }
      stream = decoder ? res.pipe(decoder()) : res;
      if (decoder) res.on('error', error => stream.destroy(error));
      stream.on('error', () => req.destroy());
      stream.on('close', () => {
        if (!res.complete) req.destroy();
      });
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) if (value !== undefined && !['content-encoding', 'content-length', 'transfer-encoding'].includes(key)) responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value);
      const status = res.statusCode || 502;
      const webBody = Readable.toWeb(stream, {
        strategy: {
          highWaterMark: 65536,
          size: chunk => chunk.length
        }
      });
      const response = new Response([204, 205, 304].includes(status) ? null : webBody, {
        status,
        headers: responseHeaders
      });
      if ([204, 205, 304].includes(status)) stream.resume();
      resolve(response);
    });
    const timer = setTimeout(() => req.destroy(new Error('Stream connection timed out.')), timeoutMs);
    req.setTimeout(idleTimeoutMs, () => req.destroy(new Error('Stream idle timeout.')));
    req.on('error', error => {
      clearTimeout(timer);
      if (stream) stream.destroy(error);
      reject(error);
    });
    req.on('close', () => clearTimeout(timer));
    req.end(body);
  });
}
export async function openStream(connection, {
  signal,
  lastEventId = '',
  fetcher = streamingFetch,
  defaultInterval
} = {}) {
  const options = streamOptions(connection, defaultInterval);
  const headers = buildRequestHeaders(connection, options);
  if (options.format === 'websocket-json') {
    return openWebSocket(connection.endpoint || connection.url, headers, options, signal);
  }
  const accept = {
    sse: 'text/event-stream',
    ndjson: 'application/x-ndjson',
    'json-seq': 'application/json-seq',
    raw: '*/*'
  };
  if (!new Headers(connection.headers || {}).has('accept')) headers.set('Accept', accept[options.format]);
  headers.set('Cache-Control', 'no-cache');
  if (options.format === 'sse' && lastEventId) headers.set('Last-Event-ID', Buffer.from(lastEventId, 'utf8').toString('latin1'));
  const {
    response,
    url
  } = await requestPage(connection.endpoint || connection.url, {
    method: options.method,
    headers: Object.fromEntries(headers),
    body: options.requestBytes,
    signal,
    timeoutMs: options.timeoutMs,
    idleTimeoutMs: options.idleTimeoutMs
  }, fetcher, options.followRedirects === true);
  if (response.status === 204 && options.format === 'sse') return {
    response,
    options,
    ended: true
  };
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Stream source returned HTTP ${response.status}.`);
  }
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  if (options.format === 'sse' && contentType.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
    await response.body?.cancel();
    throw new Error('SSE requires text/event-stream.');
  }
  return {
    response,
    options,
    contentType,
    endpoint: url.origin + url.pathname
  };
}
