const MAX_RECORD = 1024 * 1024;
const utf8 = bytes => new TextDecoder('utf-8', {
  fatal: true
}).decode(bytes);
// Frames retain their original bytes, including separators. Network chunk
// boundaries are never interpreted as event boundaries for structured formats.
export class StreamParser {
  constructor(format, {
    maxRecordBytes = MAX_RECORD
  } = {}) {
    this.format = format;
    this.limit = maxRecordBytes;
    this.pending = Buffer.alloc(0);
    this.block = [];
    this.blockBytes = 0;
    this.first = true;
    this.partialDiscarded = false;
  }
  push(chunk) {
    const bytes = Buffer.from(chunk);
    if (this.format === 'websocket-json') {
      // The WebSocket transport supplies one complete message per read. Keep its
      // original number precision and whitespace inside an RFC 7464 record.
      if (bytes.length + 2 > this.limit) throw new Error('Stream record exceeds 1 MiB.');
      try { JSON.parse(utf8(bytes)); }
      catch { throw new Error('WebSocket requires JSON text messages.'); }
      return [{ raw: Buffer.concat([Buffer.from([0x1e]), bytes, Buffer.from([10])]), events: 1 }];
    }
    if (this.format === 'raw') return bytes.length ? [{
      raw: bytes,
      events: 0
    }] : [];
    this.pending = Buffer.concat([this.pending, bytes]);
    const output = [];
    try {
      if (this.format === 'json-seq') this.sequence(output);else this.lines(output);
      if (this.pending.length + this.blockBytes > this.limit) throw new Error('Stream record exceeds 1 MiB.');
    } catch (error) {
      error.completedFrames = output;
      throw error;
    }
    return output;
  }
  lines(output, final = false) {
    while (this.pending.length) {
      let end = -1,
        length = 1;
      for (let i = 0; i < this.pending.length; i++) {
        if (this.pending[i] === 10) {
          end = i;
          break;
        }
        if (this.format === 'sse' && this.pending[i] === 13) {
          if (i === this.pending.length - 1 && !final) return;
          end = i;
          length = this.pending[i + 1] === 10 ? 2 : 1;
          break;
        }
      }
      if (end < 0) return;
      const raw = this.pending.subarray(0, end + length);
      this.pending = this.pending.subarray(end + length);
      if (raw.length + this.blockBytes > this.limit) throw new Error('Stream record exceeds 1 MiB.');
      let line = utf8(raw.subarray(0, end)).replace(/\r$/, '');
      if (this.first) {
        line = line.replace(/^\uFEFF/, '');
        this.first = false;
      }
      if (this.format === 'ndjson') {
        if (line.trim()) {
          try {
            JSON.parse(line);
          } catch {
            throw new Error('Invalid NDJSON stream record.');
          }
        }
        output.push({
          raw,
          events: line.trim() ? 1 : 0
        });
      } else {
        this.block.push({
          raw,
          line
        });
        this.blockBytes += raw.length;
        if (line === '') {
          const record = {
            raw: Buffer.concat(this.block.map(x => x.raw)),
            events: 0
          };
          const data = [];
          for (const {
            line: field
          } of this.block) {
            if (!field || field.startsWith(':')) continue;
            const colon = field.indexOf(':');
            const key = colon < 0 ? field : field.slice(0, colon);
            const value = colon < 0 ? '' : field.slice(colon + 1).replace(/^ /, '');
            if (key === 'data') data.push(value);
            if (key === 'id' && !value.includes('\0')) {
              if (Buffer.byteLength(value) > 4096) throw new Error('Stream event ID exceeds 4096 bytes.');
              record.lastEventId = value;
            }
            if (key === 'retry' && /^\d+$/.test(value)) record.retryMs = Math.min(60000, Math.max(1000, Number(value)));
          }
          record.events = data.length ? 1 : 0;
          record.preview = data.join('\n').slice(0, 2000);
          output.push(record);
          this.block = [];
          this.blockBytes = 0;
        }
      }
    }
  }
  sequence(output) {
    while (this.pending.length) {
      if (this.pending[0] !== 0x1e) throw new Error('JSON sequence records must start with a record separator.');
      const next = this.pending.indexOf(0x1e, 1);
      let accepted = false;
      // A complete JSON text followed by LF is self-contained, including
      // pretty-printed objects whose intermediate lines are not complete JSON.
      for (let pos = this.pending.indexOf(10, 1); pos >= 0 && (next < 0 || pos < next); pos = this.pending.indexOf(10, pos + 1)) {
        if (pos + 1 > this.limit) throw new Error('Stream record exceeds 1 MiB.');
        let value;
        try {
          value = JSON.parse(utf8(this.pending.subarray(1, pos)));
        } catch {
          continue;
        }
        void value;
        output.push({
          raw: this.pending.subarray(0, pos + 1),
          events: 1
        });
        this.pending = this.pending.subarray(pos + 1);
        accepted = true;
        break;
      }
      if (accepted) continue;
      if (next >= 0) throw new Error('Invalid or incomplete JSON sequence record.');
      return;
    }
  }
  finish() {
    const output = [];
    if (this.format === 'sse') this.lines(output, true);
    this.partialDiscarded = Boolean(this.pending.length || this.blockBytes);
    this.pending = Buffer.alloc(0);
    this.block = [];
    this.blockBytes = 0;
    return output;
  }
}
