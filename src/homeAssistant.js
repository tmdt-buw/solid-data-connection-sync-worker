import { connectionFetch } from "./connectionFetch.js";
import { config } from "./config.js";

export function getHomeAssistantEndpoint({ endpoint, url, port } = {}) {
  const source = String(endpoint || url || "").trim();
  if (!source) throw new Error("Home Assistant endpoint is required.");

  const hasProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(source);
  const trimmedPort = String(port || "").trim();
  const inferredProtocol =
    !hasProtocol && trimmedPort === "443" ? "https" : "http";
  const urlSource = hasProtocol ? source : `${inferredProtocol}://${source}`;

  let parsed;
  try {
    parsed = new URL(urlSource);
  } catch {
    throw new Error("Enter a valid Home Assistant URL.");
  }

  if (trimmedPort) {
    const numericPort = Number(trimmedPort);
    if (
      !Number.isInteger(numericPort) ||
      numericPort < 1 ||
      numericPort > 65535
    ) {
      throw new Error("Enter a valid Home Assistant port.");
    }
    parsed.port = trimmedPort;
  }

  const pathname =
    parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
  return `${parsed.origin}${pathname}`.replace(/\/+$/, "");
}

async function fetchHomeAssistantJson(connection, path) {
  const endpoint = getHomeAssistantEndpoint(connection);
  if (new URL(endpoint).protocol !== "https:" && !JSON.parse(process.env.WORKER_ALLOWED_INTERNAL_ORIGINS || "[]").includes(new URL(endpoint).origin)) throw new Error("Authenticated sources require HTTPS.");
  const accessToken = String(connection?.accessToken || "").trim();
  if (!accessToken) throw new Error("Home Assistant access token is required.");

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    config.requestTimeoutMs
  );

  try {
    const response = await connectionFetch(`${endpoint}${path}`, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const detail = text ? `: ${text.slice(0, 300)}` : "";
      if (response.status === 401 || response.status === 403) {
        throw new Error("Home Assistant rejected the access token.");
      }
      throw new Error(
        `Home Assistant request failed (${response.status})${detail}`
      );
    }

    return response.json();
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`Home Assistant request timed out after ${config.requestTimeoutMs}ms.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

const normalizeEntity = (state) => {
  const entityId = state?.entity_id || "";
  const attributes = state?.attributes || {};
  const domain = entityId.includes(".") ? entityId.split(".")[0] : "unknown";

  return {
    entityId,
    domain,
    state: state?.state ?? "",
    friendlyName: attributes.friendly_name || entityId,
    unit: attributes.unit_of_measurement || "",
    deviceClass: attributes.device_class || "",
    lastChanged: state?.last_changed || "",
    lastUpdated: state?.last_updated || "",
    attributes,
  };
};

export async function loadHomeAssistantEntities(connection) {
  const states = await fetchHomeAssistantJson(connection, "/api/states");
  if (!Array.isArray(states)) {
    throw new Error("Home Assistant returned an unexpected states response.");
  }

  return states
    .map(normalizeEntity)
    .filter((entity) => entity.entityId)
    .sort((a, b) => a.entityId.localeCompare(b.entityId));
}
