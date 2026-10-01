import { request } from "node:https";
import { lookup } from "node:dns";
import { parseSafeStatisticsHttpUrl } from "./statisticsUrlSafety.js";
import { decodePublicDocument } from "./publicDocumentDecode.js";

// Public cache reads never use the worker's Solid session. Resolve and validate
// the actual connection address, not just the URL, to prevent DNS rebinding.
// https://nodejs.org/docs/latest-v20.x/api/https.html#httpsrequesturl-options-callback
export function publicLookup(hostname, options, callback, resolve = lookup) {
  resolve(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address, family }) =>
      !parseSafeStatisticsHttpUrl(`https://${family === 6 ? `[${address}]` : address}/`))) {
      return callback(new Error("Public cache target resolves to a non-public address."));
    }
    const selected = options.family ? addresses.filter((a) => a.family === options.family) : addresses;
    if (!selected.length) return callback(new Error("No public address for requested family."));
    return options.all ? callback(null, selected) : callback(null, selected[0].address, selected[0].family);
  });
}

export function fetchPublicDocument(value, { timeoutMs = 15000, maxBytes = 8 * 1024 * 1024,
  maxDecodedBytes = maxBytes, accept = "application/json", signal } = {}) {
  const url = parseSafeStatisticsHttpUrl(value);
  if (!url || url.hash) return Promise.reject(new Error("Invalid public cache URL."));
  // Browser uploads can use x-gzip; accept the stored bytes without conversion.
  // https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/MIME_types/Common_types
  if (url.pathname.endsWith(".json.gz")) {
    accept = "application/gzip, application/x-gzip, application/json;q=0.9, application/octet-stream;q=0.8, */*;q=0.1";
  }
  return new Promise((resolve, reject) => {
    // No redirects, cookies, authorization, arbitrary caller headers, or proxy.
    const req = request(url, { method: "GET", lookup: publicLookup, agent: false, signal,
      headers: { Accept: accept, "Accept-Encoding": "identity", "Cache-Control": "no-cache" } }, (res) => {
      const status = res.statusCode || 502;
      if (status !== 200) {
        res.destroy();
        const error = new Error(`Public source returned ${status}.`);
        error.status = status;
        reject(error);
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) req.destroy(new Error("Public source exceeds size limit."));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        const contentType = String(res.headers["content-type"] || accept).split(";", 1)[0];
        decodePublicDocument(Buffer.concat(chunks), contentType, maxDecodedBytes)
          .then((document) => resolve({ url: url.href, ...document }), reject);
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("Public source timed out.")), timeoutMs);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end();
  });
}

export function documentResponse(doc) {
  const response = new Response(doc.body, { headers: { "Content-Type": doc.contentType } });
  Object.defineProperty(response, "url", { value: doc.url });
  return response;
}
