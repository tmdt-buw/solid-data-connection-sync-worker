import { observationOptions, observationWindow, resolveTimeUrl, recordsInWindow, mergeObservations } from './observationCore.js';
import { connectionFetch, connectionTarget } from "./connectionFetch.js";

const MiB = 1024 * 1024;
const isJson = type => /^(application|text)\/(?:[^;]+\+)?json(?:\s*;|$)/i.test(type);
const safeMime = value => /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:\s*;[^\r\n]*)?$/.test(value);
export function jsonPointer(value, pointer = "") {
  if (!pointer) return value;
  if (!pointer.startsWith("/") || /~(?![01])/u.test(pointer)) throw new Error("Use a JSON Pointer such as /data/items.");
  for (const part of pointer.slice(1).split("/").map(x => x.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) throw new Error("The configured response path was not found.");
    value = value[part];
  }
  return value;
}
export function validateRestOptions(connection) {
  const options = connection.options || {};
  const method = String(connection.method || "GET").toUpperCase();
  if (!["GET", "POST"].includes(method)) throw new Error("Automatic data collection supports GET and POST only.");
  if (method === "POST" && options.readOnlyPost !== true) throw new Error("Confirm that this POST only queries data.");
  const requestContentType = String(options.requestContentType || new Headers(connection.headers || {}).get("content-type") || "application/json").trim();
  if (!safeMime(requestContentType)) throw new Error("Enter a valid request Content-Type.");
  const requestEncoding = options.requestEncoding || "text";
  if (!["text", "base64"].includes(requestEncoding)) throw new Error("Unsupported request encoding.");
  const requestBody = String(options.requestBody ?? "");
  let requestBytes;
  if (method === "POST") {
    if (requestBody.length > 90000) throw new Error("Request body exceeds 64 KiB.");
    if (requestEncoding === "base64") {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(requestBody)) throw new Error("The request body must be valid Base64.");
      requestBytes = Buffer.from(requestBody, "base64");
    } else {
      const body = requestBody || (isJson(requestContentType) ? "{}" : "");
      requestBytes = Buffer.from(body);
    }
    if (requestBytes.length > 65536) throw new Error("Request body exceeds 64 KiB.");
    if (isJson(requestContentType)) {
      try { JSON.parse(requestBytes.toString("utf8")); }
      catch { throw new Error("The request body must be valid JSON."); }
    }
  }
  const storageMode = options.storageMode || "history"; // Existing connections retain their history.
  const responseMode = options.responseMode || "auto";
  if (storageMode === "observations") { observationOptions(options); if (options.mode === "stream" || ["text", "binary"].includes(responseMode)) throw Error("Invalid observation settings."); }
  if (options.incremental && storageMode !== "observations") throw Error("Invalid observation settings.");
  const pagination = options.pagination || (options.nextPagePath ? "json" : "none");
  if (!["original", "history", "observations"].includes(storageMode) || !["auto", "json", "text", "binary"].includes(responseMode) || !["none", "json", "link"].includes(pagination)) throw new Error("Unsupported response or storage setting.");
  if (storageMode === "original" && options.responsePath) throw new Error("Field selection requires JSON history storage.");
  if (pagination === "json" && !options.nextPagePath) throw new Error("JSON pagination requires a next-page path.");
  if ((options.responsePath || pagination === "json") && ["text", "binary"].includes(responseMode)) throw new Error("JSON paths require a JSON response.");
  for (const pointer of [options.responsePath, options.nextPagePath].filter(Boolean)) if (!pointer.startsWith("/") || /~(?![01])/u.test(pointer)) throw new Error("Use a JSON Pointer such as /data/items.");
  const maxPages = Number(options.maxPages || 1);
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 20) throw new Error("Page limit must be between 1 and 20.");
  const timeoutMs = Number(options.timeoutSeconds || 20) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new Error("Timeout must be between 1 and 60 seconds.");
  const maxResponseMiB = Number(options.maxResponseMiB ?? (storageMode !== "history" ? 8 : 2));
  if (!Number.isInteger(maxResponseMiB) || maxResponseMiB < 1 || maxResponseMiB > (storageMode !== "history" ? 32 : 2)) throw new Error("Response limit must be 1–32 MiB for original files or 1–2 MiB for JSON history.");
  return { ...options, method, requestContentType, requestBytes, storageMode, responseMode, pagination, maxPages, timeoutMs, maxBytes: maxResponseMiB * MiB };
}
// Split Link values without treating commas within a URL or quoted parameter as separators.
export function nextLink(header = "") {
  const links = []; let start = 0, quoted = false, angle = false, escaped = false;
  for (let i = 0; i <= header.length; i++) {
    const c = header[i];
    if (escaped) { escaped = false; continue; }
    if (quoted && c === "\\") { escaped = true; continue; }
    if (c === '"' && !angle) quoted = !quoted;
    if (!quoted && c === "<") angle = true;
    if (!quoted && c === ">") angle = false;
    if (i === header.length || (c === "," && !quoted && !angle)) { links.push(header.slice(start, i).trim()); start = i + 1; }
  }
  const matches = links.flatMap(link => {
    const target = /^<([^>]+)>/.exec(link);
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(link);
    return target && rel && (rel[1] || rel[2]).split(/\s+/).includes("next") ? [target[1]] : [];
  });
  if (matches.length > 1) throw new Error("Pagination has more than one next link.");
  return matches[0] || "";
}
function decodeBody(bytes, contentType, mode, needsJson) {
  const textual = /^(text\/|application\/(?:[^;]+\+)?(?:json|xml)|application\/(?:ndjson|x-ndjson|sparql-results\+json|n-triples|n-quads|trig|x-turtle|javascript|yaml|x-yaml|graphql|x-www-form-urlencoded))/i.test(contentType);
  if (mode === "binary") return { body: null, bodyType: "binary" };
  const charset = /charset\s*=\s*"?([^;"\s]+)/i.exec(contentType)?.[1] || "utf-8";
  let text;
  try { text = new TextDecoder(charset, { fatal: true }).decode(bytes); }
  catch {
    if (mode === "text" || mode === "json" || needsJson || textual) throw new Error("The response cannot be decoded with its declared charset. Use original/binary mode to preserve it.");
    return { body: null, bodyType: "binary" };
  }
  const json = mode === "json" || needsJson || (mode === "auto" && (isJson(contentType) || (!contentType && /^\s*[[{]/.test(text))));
  if (json) {
    try { return { body: JSON.parse(text), bodyType: "json" }; }
    catch { throw new Error("The source returned invalid JSON."); }
  }
  if (mode === "text" || textual || (!contentType && !/[\x00-\x08\x0b\x0e-\x1f]/.test(text))) return { body: text, bodyType: "text" };
  return { body: null, bodyType: "binary" };
}
export async function requestPage(url, init, fetcher, followRedirects) {
  let current = url, options = { ...init }, redirected = false;
  const visited = new Set();
  for (let count = 0; count <= 5; count++) {
    connectionTarget(current, JSON.parse(process.env.WORKER_ALLOWED_INTERNAL_ORIGINS || "[]"));
    if (visited.has(current)) throw new Error("Connection redirect loop.");
    visited.add(current);
    const response = await fetcher(current, { ...options, redirect: followRedirects ? "manual" : "error" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url: new URL(current), redirected };
    if (!followRedirects) throw new Error("Connection redirects are disabled. Configure the final URL or enable redirects.");
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || count === 5) throw new Error("Connection redirect limit or missing Location.");
    const target = new URL(location, current), previous = new URL(current);
    connectionTarget(target.href, JSON.parse(process.env.WORKER_ALLOWED_INTERNAL_ORIGINS || "[]"));
    if (previous.protocol === "https:" && target.protocol !== "https:") throw new Error("Connection redirects cannot downgrade HTTPS.");
    if (response.status === 303) options = { ...options, method: "GET", body: undefined };
    if (target.origin !== previous.origin) {
      if (options.method !== "GET") throw new Error("Connection redirects cannot forward a POST body to another origin.");
      // Do not forward user credentials or arbitrary custom headers to another host.
      options = { ...options, headers: { Accept: new Headers(options.headers).get("accept") || "*/*" } };
    }
    current = target.href; redirected = true;
  }
}
export function buildRequestHeaders(connection, options) {
  const first = new URL(connection.endpoint || connection.url);
  if (connection.authType && connection.authType !== "none" && first.protocol !== "https:" && !(first.protocol === "wss:" && options.format === "websocket-json")) throw new Error("Authenticated sources require HTTPS.");
  const headers = new Headers({ Accept: "*/*", ...(connection.headers || {}) });
  for (const name of ["cookie", "proxy-authorization", "authorization"]) if (headers.has(name)) throw new Error("Use the authentication fields for credentials.");
  const secret = String(connection.authSecret || "");
  if (connection.authType === "bearer") headers.set("Authorization", `Bearer ${secret}`);
  if (connection.authType === "api-key") headers.set(connection.authHeader || "X-API-Key", secret);
  if (connection.authType === "basic") headers.set("Authorization", `Basic ${Buffer.from(`${options.username || ""}:${secret}`).toString("base64")}`);
  if (connection.authType !== "none" && connection.authType && !secret) throw new Error("Authentication credential is missing.");
  if (options.method === "POST") headers.set("Content-Type", options.requestContentType);
  return headers;
}
export async function fetchCustomApi(connection, { fetcher = connectionFetch, window: suppliedWindow, now = new Date() } = {}) {
  const options = validateRestOptions(connection);
  const observations = options.storageMode === "observations" ? observationOptions(options) : null;
  const window = observations?.incremental ? suppliedWindow || observationWindow(null, observations, now) : null;
  if (window) connection = { ...connection, endpoint: resolveTimeUrl(connection.endpoint || connection.url, window) };
  const first = new URL(connection.endpoint || connection.url);
  const headers = buildRequestHeaders(connection, options);
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), options.timeoutMs);
  let next = first.href, last, bytes = 0;
  const visited = new Set(), results = [], rawPages = [];
  try {
    while (next) {
      const url = new URL(next);
      if (url.origin !== first.origin) throw new Error("Pagination must remain on the same origin.");
      if (visited.has(url.href)) throw new Error("Pagination returned a repeated URL.");
      visited.add(url.href);
      const { response, url: finalUrl } = await requestPage(url.href, {
        method: options.method, headers: Object.fromEntries(headers), signal: controller.signal,
        timeoutMs: options.timeoutMs, maxBytes: options.maxBytes - bytes,
        ...(options.method === "POST" ? { body: options.requestBytes } : {})
      }, fetcher, options.followRedirects === true);
      if (!response.ok) throw new Error(`Source returned HTTP ${response.status}.`);
      const raw = Buffer.from(await response.arrayBuffer());
      bytes += raw.length;
      if (bytes > options.maxBytes) throw new Error("Combined API response exceeds the configured size limit. No partial response was saved.");
      const contentType = response.headers.get("content-type") || "";
      const { body, bodyType } = decodeBody(raw, contentType, options.responseMode, Boolean(observations || options.responsePath || options.pagination === "json"));
      if (bodyType === "binary" && options.storageMode === "history") throw new Error("Binary responses require original-file storage.");
      results.push(jsonPointer(body, options.responsePath));
      rawPages.push({ bytes: raw, contentType: contentType || "application/octet-stream", bodyType });
      let nextValue = "";
      if (options.pagination === "json") {
        nextValue = jsonPointer(body, options.nextPagePath);
        if (nextValue !== null && nextValue !== "" && typeof nextValue !== "string") throw new Error("The next-page field must contain a URL or null.");
      } else if (options.pagination === "link") nextValue = nextLink(response.headers.get("link") || "");
      next = nextValue ? new URL(nextValue, finalUrl).href : "";
      if (next && rawPages.length >= options.maxPages) throw new Error("More pages exist than the configured limit. No partial response was saved.");
      const safeHeaders = {};
      for (const name of ["content-type", "etag", "last-modified"]) if (response.headers.has(name)) safeHeaders[name] = response.headers.get(name);
      last = { endpoint: first.origin + first.pathname, finalUrl: finalUrl.origin + finalUrl.pathname,
        method: options.method, status: response.status, statusText: response.statusText,
        contentType, headers: safeHeaders, bodyType, truncated: false };
    }
    let body = results.length === 1 ? results[0] : results.flat();
    if (observations) body = mergeObservations([], recordsInWindow(body, observations, window), observations).rows;
    return { ...last, body, rawPages, ...(window ? { window } : {}),
      storageMode: options.storageMode, pages: rawPages.length, bytes };
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Source request timed out.");
    throw error;
  } finally { clearTimeout(timer); }
}
