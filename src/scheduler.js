import { config } from "./config.js";
import { syncParticipant } from "./syncJob.js";

export class SyncScheduler {
  constructor({ store, authManager }) {
    this.store = store;
    this.authManager = authManager;
    this.timer = null;
    this.running = false;
    this.inFlight = new Map();
  }

  start() {
    if (this.timer) return;

    const intervalMs = config.syncTickSeconds * 1000;
    this.timer = setInterval(() => {
      this.runAll().catch((error) => {
        console.error("Scheduled sync failed:", error);
      });
    }, intervalMs);

    setTimeout(() => {
      this.runAll().catch((error) => {
        console.error("Initial sync failed:", error);
      });
    }, 3000);
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async runAll() {
    if (this.running) return;
    this.running = true;
    try {
      const participants = this.store.listParticipants();
      for (const participant of participants) {
        await this.runOne(participant.webId);
      }
    } finally {
      this.running = false;
    }
  }

  async runOne(webId) {
    if (this.resourceMoves?.blocked(webId)) return;
    const participant = this.store.getParticipant(webId);
    if (!participant || !participant.enabled) {
      throw new Error("Participant is not registered or disabled.");
    }

    if (this.inFlight.has(webId)) return this.inFlight.get(webId);
    const job = syncParticipant(participant, this.authManager, this.store).finally(() => this.inFlight.delete(webId));
    this.inFlight.set(webId, job);
    return job;
  }
}
