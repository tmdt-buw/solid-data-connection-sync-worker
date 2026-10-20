import http from "node:http";
import { parseSafeStatisticsHttpUrl } from "./statisticsUrlSafety.js";
import https from "node:https";
import { publicLookup } from "./publicCacheFetch.js";
import { gunzip, inflate, brotliDecompress } from "node:zlib";
import { promisify } from "node:util";

const forbiddenHeaders = new Set(["host", "connection", "proxy-authorization", "proxy-connection", "transfer-encoding", "content-length", "upgrade"]);
export function connectionTarget(value, internalOrigins = []) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error("Connection target must be an HTTP(S) URL without credentials or a fragment.");
  const internal = internalOrigins.includes(url.origin);
  const publicCheck = new URL(url.href); publicCheck.protocol = "https:";
  if (!internal && !parseSafeStatisticsHttpUrl(publicCheck.href))
    throw new Error("Connection target is not public.");
  return { url, internal };
}
// This transport pins the checked DNS addresses at connection time. Redirects
// are rejected, including redirects from a public host into a private network.
export function connectionFetch(value, { method = "GET", headers = {}, signal, body,
  timeoutMs = 15000, maxBytes = 1024 * 1024, redirect = "error",
  internalOrigins = JSON.parse(process.env.WORKER_ALLOWED_INTERNAL_ORIGINS || "[]"),
  requestImpl } = {}) {
  const { url, internal } = connectionTarget(value, internalOrigins);
  if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method))
    throw new Error("Unsupported connection method.");
  const clean = new Headers(headers);
  for (const key of clean.keys()) if (forbiddenHeaders.has(key)) throw new Error("Unsafe connection header.");
  clean.set("Accept-Encoding", "identity");
  return new Promise((resolve, reject) => {
    const request = requestImpl || (url.protocol === "https:" ? https.request : http.request);
    const req = request(url, { method, headers: Object.fromEntries(clean),
      signal, agent: false, ...(internal ? {} : { lookup: publicLookup }) }, res => {
      const status = res.statusCode || 502;
      if (status >= 300 && status < 400 && redirect !== "manual") {
        res.destroy(); reject(new Error("Connection redirects are not allowed. Configure the final URL.")); return;
      }
      let size = 0; const chunks = [];
      res.on("error", reject);
      res.on("data", chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          const error = new Error("Connection response exceeds the size limit.");
          reject(error); req.destroy(error); res.destroy(error);
        }
        else chunks.push(chunk);
      });
      res.on("end", async () => {
        if (size > maxBytes) return;
        try {
          let bytes = Buffer.concat(chunks);
          const encoding = String(res.headers["content-encoding"] || "identity").toLowerCase();
          const decompress = { gzip: gunzip, deflate: inflate, br: brotliDecompress }[encoding];
          if (decompress) bytes = await promisify(decompress)(bytes, { maxOutputLength: maxBytes });
          else if (encoding !== "identity") throw new Error("Unsupported response encoding.");
          if (bytes.length > maxBytes) throw new Error("Connection response exceeds the decoded size limit.");
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers))
            if (value !== undefined && !["content-encoding", "content-length", "transfer-encoding"].includes(key))
              responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : value);
          const response = new Response([204, 205, 304].includes(status) || method === "HEAD" ? null : bytes,
            { status, headers: responseHeaders });
          Object.defineProperty(response, "url", { value: url.href });
          resolve(response);
        } catch (error) { reject(error); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("Connection request timed out.")), timeoutMs);
    req.on("close", () => clearTimeout(timer)); req.on("error", reject); req.end(body);
  });
}
