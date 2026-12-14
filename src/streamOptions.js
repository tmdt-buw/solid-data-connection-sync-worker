import { config } from './config.js';
import { validateRestOptions } from './restApi.js';
export const isStreamConnection = connection => connection?.options?.mode === 'stream';
export function streamOptions(connection, defaultInterval = config.syncTickSeconds) {
  const options = connection.options || {};
  const format = options.streamFormat || 'sse';
  if (!['sse', 'ndjson', 'json-seq', 'raw', 'websocket-json'].includes(format)) throw new Error('Unsupported stream format.');
  const interval = Number(options.streamIntervalSeconds || defaultInterval);
  if (!Number.isInteger(interval) || interval < 10 || interval > 86400) throw new Error('Stream storage interval must be between 10 and 86400 seconds.');
  const maxMiB = Number(options.streamSegmentMiB || 1);
  if (!Number.isInteger(maxMiB) || maxMiB < 1 || maxMiB > 8) throw new Error('Stream segments must be between 1 and 8 MiB.');
  const idle = Number(options.streamIdleSeconds || 300);
  if (!Number.isInteger(idle) || idle < 15 || idle > 3600) throw new Error('Stream idle timeout must be between 15 and 3600 seconds.');
  if (format === 'sse' && (connection.method || 'GET').toUpperCase() !== 'GET') throw new Error('SSE streams use GET.');
  if (format === 'websocket-json') {
    const endpoint = new URL(connection.endpoint || connection.url);
    if (endpoint.protocol !== 'wss:') throw new Error('WebSocket streams require a wss:// URL.');
    if (String(connection.method || 'GET').toUpperCase() !== 'GET') throw new Error('WebSocket streams use GET.');
  }
  const rest = validateRestOptions({
    ...connection,
    options: {
      ...options,
      storageMode: 'original',
      responseMode: 'binary',
      pagination: 'none',
      responsePath: '',
      nextPagePath: '',
      maxResponseMiB: 8
    }
  });
  return {
    ...rest,
    format,
    intervalMs: interval * 1000,
    maxSegmentBytes: maxMiB * 1024 * 1024,
    idleTimeoutMs: idle * 1000
  };
}
