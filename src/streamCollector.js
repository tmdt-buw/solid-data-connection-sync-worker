import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { StreamParser } from './streamParser.js';
import { openStream } from './streamTransport.js';
import { streamOptions } from './streamOptions.js';
const sourceKey = connection => createHash('sha256').update(JSON.stringify([connection.endpoint || connection.url, connection.method, connection.headers, connection.authType, connection.authHeader, connection.authSecret, connection.options?.username, connection.options?.streamFormat, connection.options?.requestBody, connection.options?.requestContentType, connection.options?.requestEncoding])).digest('hex');
export class StreamCollector {
  constructor({
    key,
    webId,
    connection,
    indexUrl,
    store,
    write,
    open = openStream,
    defaultInterval,
    timerMs
  }) {
    Object.assign(this, {
      key,
      webId,
      connection,
      indexUrl,
      store,
      write,
      open,
      defaultInterval,
      timerMs
    });
    this.options = streamOptions(connection, defaultInterval);
    this.stopController = new AbortController();
    this.stopping = false;
    this.done = false;
    this.flushPromise = null;
    this.current = null;
    this.rateStart = Date.now();
    this.rateBytes = 0;
  }
  start() {
    this.promise = this.run().catch(() => this.store.set(this.key, {
      status: 'error',
      lastError: 'Stream could not be started. Check settings and Pod access.'
    })).finally(() => {
      this.done = true;
    });
    return this;
  }
  flush(reason = 'interval') {
    if (this.flushPromise) return this.flushPromise;
    this.flushPromise = (async () => {
      this.store.rotate(this.key, reason);
      for (const segment of this.store.pending(this.key)) {
        await this.write(segment);
        this.store.ack(segment);
      }
    })().finally(() => {
      this.flushPromise = null;
    });
    return this.flushPromise;
  }
  accept(frame) {
    this.store.append(this.key, frame);
    if (frame.retryMs) this.retryMs = frame.retryMs;
  }
  async run() {
    const old = this.store.get(this.key);
    if (old) while (!this.stopping) {
      try {
        await this.flush('restart');
        break;
      } catch {
        this.store.set(this.key, {
          status: 'storage-error',
          lastError: 'Stream segment is pending. Check Pod access; received data is retained.'
        });
        try {
          await sleep(5000, undefined, {
            signal: this.stopController.signal
          });
        } catch {
          return;
        }
      }
    }
    if (this.stopping) return;
    const source = sourceKey(this.connection);
    this.store.set(this.key, {
      webId: this.webId,
      id: this.connection.id,
      indexUrl: this.indexUrl,
      format: this.options.format,
      sourceKey: source,
      intervalSeconds: this.options.intervalMs / 1000,
      lastEventId: old?.sourceKey === source ? this.store.get(this.key)?.lastEventId || '' : '',
      possibleGap: Boolean(old?.possibleGap || old?.status === 'connected'),
      status: 'connecting',
      lastError: ''
    });
    let attempts = 0;
    const timer = setInterval(() => {
      this.flush().catch(() => {
        this.storageFailed = true;
        this.current?.abort();
        this.store.set(this.key, {
          status: 'storage-error',
          lastError: 'Stream segment is pending. Check Pod access; received data is retained.'
        });
      });
    }, this.timerMs || this.options.intervalMs);
    timer.unref?.();
    try {
      while (!this.stopping) {
        this.current = new AbortController();
        const signal = AbortSignal.any([this.current.signal, this.stopController.signal]);
        let parser,
          reader,
          ended = false;
        try {
          await this.flush('reconnect');
          this.storageFailed = false;
          if (this.stopping) break;
          const state = this.store.get(this.key);
          this.store.set(this.key, {
            status: 'connecting',
            lastError: ''
          });
          const opened = await this.open(this.connection, {
            signal,
            lastEventId: state.lastEventId,
            defaultInterval: this.defaultInterval
          });
          if (opened.ended) {
            this.store.set(this.key, {
              status: 'ended',
              lastError: ''
            });
            ended = true;
            break;
          }
          this.store.set(this.key, {
            status: 'connected',
            contentType: opened.contentType,
            lastError: ''
          });
          parser = new StreamParser(this.options.format);
          reader = opened.response.body.getReader();
          while (!this.stopping) {
            const {
              value,
              done
            } = await reader.read();
            if (done) break;
            if (Date.now() - this.rateStart >= 60000) {
              this.rateStart = Date.now();
              this.rateBytes = 0;
            }
            this.rateBytes += value.byteLength;
            if (this.rateBytes > 32 * 1024 * 1024) throw new Error('Stream rate limit exceeded.');
            let events = 0,
              frames,
              parseError;
            try {
              frames = parser.push(value);
            } catch (error) {
              frames = error.completedFrames || [];
              parseError = error;
            }
            for (const frame of frames) {
              const buffer = this.store.buffer(this.key);
              if (buffer.bytes + frame.raw.length > this.options.maxSegmentBytes || buffer.count >= 1000) await this.flush('size');
              this.accept(frame);
              events += frame.events || 0;
            }
            const previous = this.store.get(this.key);
            this.store.set(this.key, {
              lastReceivedAt: new Date().toISOString(),
              receivedBytes: (previous.receivedBytes || 0) + value.byteLength,
              receivedEvents: (previous.receivedEvents || 0) + events
            });
            if (parseError) throw parseError;
            attempts = 0;
          }
        } catch (error) {
          if (!this.stopping) {
            const message = error?.message || '';
            const safe = /^(Stream source returned HTTP \d+\.|Stream (idle timeout|connection timed out|record exceeds 1 MiB|event ID exceeds 4096 bytes|rate limit exceeded)\.|WebSocket requires JSON text messages\.|WebSocket streams require a wss:\/\/ URL\.|WebSocket streams use GET\.|SSE requires text\/event-stream\.|Invalid NDJSON stream record\.|Invalid or incomplete JSON sequence record\.|JSON sequence records must start with a record separator\.)$/.test(message);
            this.store.set(this.key, {
              status: this.storageFailed ? 'storage-error' : 'reconnecting',
              lastError: this.storageFailed ? 'Stream segment is pending. Check Pod access; received data is retained.' : safe ? message : 'Stream interrupted. Retrying; check source and credentials.',
              possibleGap: true
            });
          }
        } finally {
          this.current.abort();
          try {
            await reader?.cancel();
          } catch {/* Transport is already closed. */}
          reader?.releaseLock();
          if (parser) {
            try {
              for (const frame of parser.finish()) this.accept(frame);
            } catch {
              this.store.set(this.key, {
                possibleGap: true
              });
            }
            if (parser.partialDiscarded) this.store.set(this.key, {
              possibleGap: true
            });
          }
          try {
            await this.flush(this.stopping ? 'stop' : 'disconnect');
          } catch {
            this.storageFailed = true;
            this.store.set(this.key, {
              status: 'storage-error',
              lastError: 'Stream segment is pending. Check Pod access; received data is retained.'
            });
          }
        }
        if (ended || this.stopping) break;
        this.store.set(this.key, {
          status: this.storageFailed ? 'storage-error' : 'reconnecting',
          possibleGap: true
        });
        const delay = this.rateBytes > 32 * 1024 * 1024 ? 60000 : Math.min(60000, (this.retryMs || 2000) * 2 ** Math.min(attempts++, 5));
        try {
          await sleep(delay, undefined, {
            signal: this.stopController.signal
          });
        } catch {
          break;
        }
      }
    } finally {
      clearInterval(timer);
      await this.flush('stop').catch(() => {});
      if (this.stopping) this.store.set(this.key, {
        status: 'stopped'
      });
    }
  }
  async stop() {
    this.stopping = true;
    this.stopController.abort();
    this.current?.abort();
    await this.promise;
    await this.flush('stop').catch(() => {});
  }
}
