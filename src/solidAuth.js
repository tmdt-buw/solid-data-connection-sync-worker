import { Session } from "@inrupt/solid-client-authn-node";
import { config } from "./config.js";

const isAuthError = (error) => {
  const status = error?.statusCode || error?.response?.status || error?.status;
  return status === 401 || status === 403;
};

export class SolidAuthManager {
  constructor() {
    this.serviceSession = null;
    this.participantSessions = new Map();
  }

  async getServiceFetch() {
    if (!config.workerClientId || !config.workerClientSecret || !config.workerOidcIssuer) {
      throw new Error("Worker service credentials are not configured.");
    }

    if (!this.serviceSession) {
      this.serviceSession = new Session();
      await this.serviceSession.login({
        oidcIssuer: config.workerOidcIssuer,
        clientId: config.workerClientId,
        clientSecret: config.workerClientSecret,
      });
    }

    return this.serviceSession.fetch.bind(this.serviceSession);
  }

  async getParticipantFetch(participant) {
    if (!participant?.credentialId || !participant?.credentialSecret) {
      throw new Error("Participant credentials are not registered.");
    }

    const cacheKey = participant.webId;
    const cached = this.participantSessions.get(cacheKey);
    if (cached) return cached.fetch.bind(cached);

    const session = new Session();
    await session.login({
      oidcIssuer: participant.oidcIssuer,
      clientId: participant.credentialId,
      clientSecret: participant.credentialSecret,
    });
    this.participantSessions.set(cacheKey, session);
    return session.fetch.bind(session);
  }

  async withFetch(participant, action) {
    const mode = config.authMode;

    if (mode === "participant") {
      return action(await this.getParticipantFetch(participant), "participant");
    }

    if (mode !== "auto") {
      return action(await this.getServiceFetch(), "service");
    }

    try {
      return await action(await this.getServiceFetch(), "service");
    } catch (error) {
      if (!isAuthError(error)) throw error;
      return action(await this.getParticipantFetch(participant), "participant");
    }
  }
}
