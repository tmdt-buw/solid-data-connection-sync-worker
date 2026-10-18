import { connectionFetch } from "./connectionFetch.js";
import { config } from "./config.js";

const MAX_RESPONSE_CHARS = 500000;

const normalizeEndpoint = (connection = {}) => {
  const source = String(connection.endpoint || connection.url || "").trim();
  if (!source) throw new Error("Custom API endpoint is required.");

  try {
    return new URL(source).toString().replace(/\/+$/, "");
  } catch {
    throw new Error("Custom API endpoint is not a valid URL.");
  }
};

const normalizeHeaders = (headers = {}) => {
  const normalized = {};
  Object.entries(headers || {}).forEach(([key, value]) => {
    const headerName = String(key || "").trim();
    if (!headerName) return;
    normalized[headerName] = String(value ?? "");
  });
  return normalized;
};

const buildRequestHeaders = (connection = {}) => {
  const headers = {
    Accept: "application/json",
    ...normalizeHeaders(connection.headers),
  };

  const authType = String(connection.authType || "none").toLowerCase();
  const secret = String(connection.authSecret || "").trim();
  if (authType === "bearer" && secret) {
    headers.Authorization = `Bearer ${secret}`;
  }
  if (authType === "api-key" && secret) {
    const headerName = String(connection.authHeader || "X-API-Key").trim();
    if (!headerName) throw new Error("Custom API key header name is required.");
    headers[headerName] = secret;
  }

  return headers;
};

const responseHeadersToObject = (headers) => {
  const result = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
};

const parseResponseBody = (text, contentType) => {
  const trimmed = text.trim();
  const isJson =
    contentType.includes("application/json") ||
    contentType.includes("+json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[");

  if (!isJson || !trimmed) {
    return { body: text, bodyType: "text" };
  }

  try {
    return { body: JSON.parse(text), bodyType: "json" };
  } catch {
    return { body: text, bodyType: "text" };
  }
};

export async function fetchCustomApi(connection) {
  const endpoint = normalizeEndpoint(connection);
  const method = String(connection.method || "GET").trim().toUpperCase();

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    config.requestTimeoutMs
  );

  try {
    const response = await connectionFetch(endpoint, {
      method,
      signal: controller.signal,
      headers: buildRequestHeaders(connection),
    });

    let text = await response.text();
    const truncated = text.length > MAX_RESPONSE_CHARS;
    if (truncated) {
      text = text.slice(0, MAX_RESPONSE_CHARS);
    }

    const contentType = response.headers.get("content-type") || "";
    const parsedBody = truncated
      ? { body: text, bodyType: "text" }
      : parseResponseBody(text, contentType);

    if (!response.ok) {
      throw new Error(
        `Custom API request failed (${response.status} ${response.statusText}).`
      );
    }

    return {
      endpoint,
      finalUrl: response.url || endpoint,
      method,
      status: response.status,
      statusText: response.statusText,
      contentType,
      headers: responseHeadersToObject(response.headers),
      truncated,
      ...parsedBody,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(
        `Custom API request timed out after ${config.requestTimeoutMs}ms.`
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
