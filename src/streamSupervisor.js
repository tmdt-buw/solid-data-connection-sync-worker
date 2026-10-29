import { createHash } from 'node:crypto';
import { config } from './config.js';
import { loadCustomConnections, scopedParticipantFetch } from './solidConnections.js';
import { streamOptions, isStreamConnection } from './streamOptions.js';
import { streamIndexUrl, saveStreamSegment } from './streamStorage.js';
import { streamKey } from './streamStore.js';
import { StreamCollector } from './streamCollector.js';
export class StreamSupervisor {
  constructor({
    participants,
    authManager,
    store,
    load = loadCustomConnections,
    Collector = StreamCollector
  }) {
    Object.assign(this, {
      participants,
      authManager,
      store,
      load,
      Collector
    });
    this.jobs = new Map();
    this.locks = new Map();
    this.closing = false;
  }
  start() {
    this.timer = setInterval(() => this.reconcile().catch(() => {}), 30000);
    this.timer.unref?.();
    this.reconcile().catch(() => {});
  }
  async reconcile() {
    const participants = this.participants.listParticipants();
    const enabled = new Set(participants.map(p => p.webId));
    for (const [key, job] of this.jobs) if (!enabled.has(job.webId)) {
      await job.collector.stop();
      this.jobs.delete(key);
    }
    for (const participant of participants) await this.reconcileOne(participant.webId).catch(() => {});
  }
  reconcileOne(webId) {
    if (this.closing || this.resourceMoves?.blocked(webId)) return Promise.resolve();
    if (this.locks.has(webId)) return this.locks.get(webId);
    const promise = this.reconcileParticipant(webId).finally(() => this.locks.delete(webId));
    this.locks.set(webId, promise);
    return promise;
  }
  async reconcileParticipant(webId) {
    const participant = this.participants.getParticipant(webId);
    if (!participant?.enabled) {
      await this.stopParticipant(webId);
      return;
    }
    let connections;
    try {
      connections = await this.authManager.withFetch(participant, fetch => this.load(webId, scopedParticipantFetch(webId, fetch)));
    } catch {
      await this.stopParticipant(webId);
      for (const row of this.store.list(webId)) this.store.set(row.key, {
        status: 'error',
        lastError: 'Stream settings could not be checked. Collection is stopped.'
      });
      return;
    }
    const active = connections.filter(c => isStreamConnection(c) && c.options.enabled !== false);
    const wanted = new Set(active.map(c => streamKey(webId, c.id)));
    for (const [key, job] of this.jobs) if (job.webId === webId && !wanted.has(key)) {
      await job.collector.stop();
      this.jobs.delete(key);
    }
    for (const connection of active) {
      if (this.closing || this.resourceMoves?.blocked(webId) || !this.participants.getParticipant(webId)?.enabled) return;
      const key = streamKey(webId, connection.id);
      const fingerprint = createHash('sha256').update(JSON.stringify(connection)).digest('hex');
      const old = this.jobs.get(key);
      if (old?.fingerprint === fingerprint && (!old.collector.done || this.store.get(key)?.status === 'ended')) continue; // Includes intentionally ended SSE 204 streams.
      if (old) {
        await old.collector.stop();
        this.jobs.delete(key);
      }
      try {
        streamOptions(connection);
        const indexUrl = streamIndexUrl(webId, connection);
        if ([...this.jobs.values()].filter(j => !j.collector.done).length >= 16 || [...this.jobs.values()].filter(j => j.webId === webId && !j.collector.done).length >= 4) throw new Error('Too many active streams.');
        const write = segment => this.authManager.withFetch(participant, fetch => {
          const scoped = scopedParticipantFetch(webId, fetch);
          const timed = (url, options = {}) => scoped(url, {
            ...options,
            signal: AbortSignal.timeout(20000)
          });
          return saveStreamSegment(timed, segment);
        });
        const collector = new this.Collector({
          key,
          webId,
          connection,
          indexUrl,
          store: this.store,
          write,
          defaultInterval: config.syncTickSeconds
        }).start();
        this.jobs.set(key, {
          webId,
          fingerprint,
          collector
        });
      } catch (error) {
        this.store.set(key, {
          webId,
          id: connection.id,
          status: 'error',
          lastError: error.message === 'Too many active streams.' ? error.message : 'Invalid stream settings or storage path.'
        });
      }
    }
  }
  async stopParticipant(webId) {
    for (const [key, job] of this.jobs) if (job.webId === webId) {
      await job.collector.stop();
      this.jobs.delete(key);
    }
  }
  async stop() {
    this.closing = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.jobs.values()].map(job => job.collector.stop()));
    this.jobs.clear();
  }
  status(webId) {
    return this.store.publicStatus(webId);
  }
}
