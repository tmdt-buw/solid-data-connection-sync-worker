import { OBSERVATION_ERRORS } from './observationCore.js';
import { isStreamConnection } from './streamOptions.js';
import { previewStream } from './streamPreview.js';
import { sealSourceSecret } from "./connectionSecrets.js";
import { decryptManagerSecret } from "./secrets.js";
import { fetchCustomApi } from "./restApi.js";
import { loadHomeAssistantEntities } from "./homeAssistant.js";
const validName = value => typeof value === "string" && /^[a-z0-9._-]{1,160}$/.test(value);
export function registerConnectionRoutes(app) {
  const pending = new Set(),
    requests = new Map();
  function limit(req, res) {
    const webId = req.authenticatedWebId;
    const now = Date.now();
    for (const [id, row] of requests) if (row.until < now) requests.delete(id);
    const row = requests.get(webId) || {
      until: now + 60000,
      count: 0
    };
    if (pending.has(webId) || pending.size >= 2 || row.count >= 12 || requests.size > 5000) {
      res.status(429).json({
        error: "Please wait before testing another connection."
      });
      return false;
    }
    row.count++;
    requests.set(webId, row);
    return true;
  }
  app.post("/participants/seal", (req, res) => {
    if (!limit(req, res)) return;
    const {
      name,
      secret
    } = req.body;
    if (!validName(name) || typeof secret !== "string" || !secret || secret.length > 16384) return res.status(400).json({
      error: "Invalid connection credential."
    });
    try {
      res.set("Cache-Control", "no-store").json({
        encryptedSecret: sealSourceSecret(secret, req.authenticatedWebId, name, req.body.endpoint)
      });
    } catch {
      res.status(503).json({
        error: "Connection encryption is unavailable."
      });
    }
  });
  app.post("/participants/preview", async (req, res) => {
    if (!limit(req, res)) return;
    const webId = req.authenticatedWebId;
    pending.add(webId);
    res.set("Cache-Control", "no-store");
    try {
      const {
        kind,
        connection = {}
      } = req.body;
      if (!validName(connection.id)) throw new Error("Invalid connection identifier.");
      const home = kind === "home-assistant";
      const name = home ? connection.id === "homeassistant" ? "homeassistant" : `homeassistant-${connection.id}` : `custom-connection-${connection.id}`;
      const encrypted = connection.encryptedSecret || "";
      const secret = connection.secret || (encrypted ? decryptManagerSecret(encrypted, webId, name, connection.endpoint) : "");
      const protocol = new URL(connection.endpoint).protocol;
      if (secret && protocol !== "https:" && !(protocol === "wss:" && !home && isStreamConnection(connection) && connection.options.streamFormat === "websocket-json")) throw new Error("Authenticated sources require HTTPS.");
      if (home) {
        const entities = await loadHomeAssistantEntities({
          endpoint: connection.endpoint,
          accessToken: secret
        });
        res.json({
          ok: true,
          entities,
          count: entities.length
        });
      } else if (isStreamConnection(connection)) {
        res.json(await previewStream({...connection,authSecret:secret}));
      } else {
        const result = await fetchCustomApi({
          ...connection,
          authSecret: secret
        });
        const binary = result.rawPages.some(page => page.bodyType === "binary");
        const preview = binary ? "" : typeof result.body === "string"
          ? result.body : JSON.stringify(result.body, null, 2);
        res.json({
          ok: true,
          status: result.status,
          contentType: result.contentType,
          pages: result.pages,
          bytes: result.bytes,
          binary,
          files: result.rawPages.map(page => ({ contentType: page.contentType, bytes: page.bytes.length })),
          preview: preview.slice(0, 12000),
          previewTruncated: preview.length > 12000,
          ...(result.window ? { window: result.window } : {})
        });
      }
    } catch (error) {
      // Errors from transport/headers can include user-supplied values. Never
      // return those values or persist them in application logs.
      const message = error?.message || "";
      const streamSafe = /^(Unsupported stream format\.|Stream (storage interval|segments|idle timeout) must be .*|SSE streams use GET\.|WebSocket requires JSON text messages\.|WebSocket streams require a wss:\/\/ URL\.|WebSocket streams use GET\.|SSE requires text\/event-stream\.|Stream source returned HTTP \d+\.|Invalid NDJSON stream record\.|Invalid or incomplete JSON sequence record\.|Stream record exceeds 1 MiB\.)$/.test(message);
      const safe = OBSERVATION_ERRORS.includes(message) || streamSafe || /^(Source returned HTTP \d+\.|Source request timed out\.|The source returned invalid JSON\.|The configured response path was not found\.|Pagination .*|More pages .*|Combined API .*|Use a JSON Pointer .*|Automatic data collection .*|Confirm that .*|The request body .*|Request body .*|Page limit .*|Timeout .*|Connection secret cannot .*|Authenticated sources require HTTPS\.|Home Assistant rejected the access token\.|Enter a valid request Content-Type\.|Unsupported request encoding\.|Unsupported response or storage setting\.|Field selection requires JSON history storage\.|JSON pagination requires a next-page path\.|JSON paths require a JSON response\.|Response limit .*|The response cannot be decoded .*|Binary responses require original-file storage\.|Connection redirect.*|Connection response exceeds .*)$/.test(message);
      res.status(400).json({
        error: safe ? message : "Connection test failed. Check the final HTTPS URL, credential, network access and response size."
      });
    } finally {
      pending.delete(webId);
    }
  });
}
