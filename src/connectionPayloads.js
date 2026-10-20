import { createHash } from "node:crypto";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const extensions = {
  "application/json": "json", "application/geo+json": "geojson", "application/ld+json": "jsonld",
  "text/csv": "csv", "text/tab-separated-values": "tsv", "application/xml": "xml", "text/xml": "xml",
  "text/turtle": "ttl", "application/n-triples": "nt", "application/n-quads": "nq",
  "application/trig": "trig", "application/rdf+xml": "rdf", "text/plain": "txt",
  "text/html": "html", "application/pdf": "pdf", "application/zip": "zip",
  "application/gzip": "gz", "image/png": "png", "image/jpeg": "jpg", "image/svg+xml": "svg",
  "application/vnd.ms-excel": "xls", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/event-stream": "sse", "application/json-seq": "jsonseq", "application/x-ndjson": "ndjson", "application/octet-stream": "bin",
};

// Payloads are immutable downloads; the index records their source media type.
// octet-stream avoids Pod-side RDF conversion and execution of downloaded HTML.
export async function saveOriginalPayloads(fetch, indexUrl, pages) {
  const resources = [];
  for (const page of pages) {
    if (!Buffer.isBuffer(page.bytes) || page.bytes.length > 32 * 1024 * 1024)
      throw new Error("Invalid original response payload.");
    const contentType = page.contentType || "application/octet-stream";
    const extension = extensions[contentType.split(";")[0].trim().toLowerCase()] || "bin";
    const sha256 = hash(page.bytes);
    const nameHash = hash(Buffer.concat([Buffer.from(contentType + "\0"), page.bytes]));
    const url = `${indexUrl}.response-${nameHash}.${extension}`;
    const response = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "If-None-Match": "*" },
      body: page.bytes,
    });
    if (response.status === 412) {
      const existing = await fetch(url, { headers: { Accept: "application/octet-stream" } });
      if (!existing.ok || !existing.body) throw new Error("Original response file could not be verified.");
      const reader = existing.body.getReader(), digest = createHash("sha256");
      let bytes = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.length;
          if (bytes > page.bytes.length) {
            await reader.cancel();
            throw new Error("Original response file collision; existing data was not overwritten.");
          }
          digest.update(next.value);
        }
      } finally { reader.releaseLock(); }
      if (bytes !== page.bytes.length || digest.digest("hex") !== sha256)
        throw new Error("Original response file collision; existing data was not overwritten.");
    } else if (!response.ok) {
      throw new Error(`Original response could not be saved (${response.status}).`);
    }
    resources.push({ url, content_type: contentType, bytes: page.bytes.length, sha256 });
  }
  return resources;
}
