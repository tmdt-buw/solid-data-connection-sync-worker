import { saveOriginalPayloads } from './connectionPayloads.js';
import { appendHistory } from './connectionHistory.js';
import { getConnectionsContainerUrl } from './solidConnections.js';
import { isStatisticsUrlWithinBase } from './statisticsUrlSafety.js';
export function streamIndexUrl(webId, connection) {
  const base = getConnectionsContainerUrl(webId);
  const url = new URL(connection.storageDocumentUrl || `custom-${connection.id}-sync.json`, base);
  if (url.username || url.password || url.search || url.hash || !isStatisticsUrlWithinBase(url.href, base) || !url.pathname.endsWith('.json')) throw new Error('Stream storage must be a JSON index in this Pod connection area.');
  // A distinct index protects any earlier periodic-download history.
  return url.href + '.stream.json';
}
export async function saveStreamSegment(fetch, segment) {
  const resources = await saveOriginalPayloads(fetch, segment.indexUrl, [{
    bytes: Buffer.from(segment.raw, 'base64'),
    contentType: segment.contentType
  }]);
  return appendHistory(fetch, segment.indexUrl, {
    profile: 'Custom API Response',
    stream_format: segment.format,
    updated_at: segment.end
  }, {
    captured_at: segment.end,
    stream_segment_id: segment.id,
    started_at: segment.start,
    ended_at: segment.end,
    body_type: 'stream-segment',
    body: {
      resources
    },
    events: segment.events,
    bytes: segment.bytes,
    reason: segment.reason
  }, {
    idempotencyField: 'stream_segment_id'
  });
}
