import { openStream } from './streamTransport.js';
import { StreamParser } from './streamParser.js';
export async function previewStream(connection, {
  durationMs = 5000,
  open = openStream
} = {}) {
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), durationMs);
  const frames = [];
  let reader,
    opened,
    bytes = 0,
    events = 0,
    limited = false;
  try {
    opened = await open(connection, {
      signal: controller.signal
    });
    if (opened.ended) return {
      ok: true,
      stream: true,
      ended: true,
      status: 204,
      bytes: 0,
      events: 0,
      preview: ''
    };
    const parser = new StreamParser(opened.options.format);
    reader = opened.response.body.getReader();
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const remaining = 65536 - bytes;
      if (opened.options.format === 'websocket-json' && item.value.byteLength > remaining) {
        // Parse the complete message. Only the displayed portion is truncated.
        const [frame] = parser.push(item.value);
        frames.push(frame.raw.subarray(0, remaining));
        bytes += remaining;
        events += frame.events;
        limited = true;
        break;
      }
      const chunk = Buffer.from(item.value).subarray(0, remaining);
      bytes += chunk.length;
      for (const frame of parser.push(chunk)) {
        events += frame.events || 0;
        frames.push(frame.raw);
      }
      if (bytes >= 65536 || events >= 5) {
        limited = true;
        break;
      }
    }
  } catch (error) {
    if (!opened || !controller.signal.aborted) throw error;
    limited = true;
  } finally {
    clearTimeout(timer);
    controller.abort();
    try {
      await reader?.cancel();
    } catch {}
    reader?.releaseLock();
  }
  const raw = Buffer.concat(frames),
    binary = opened.options.format === 'raw';
  return {
    ok: true,
    stream: true,
    status: opened.response.status,
    contentType: opened.contentType,
    bytes,
    events,
    binary,
    preview: binary ? raw.subarray(0, 128).toString('hex') : raw.subarray(0, 12000).toString('utf8'),
    previewEncoding: binary ? 'hex' : 'text',
    previewTruncated: limited || raw.length > 12000
  };
}
