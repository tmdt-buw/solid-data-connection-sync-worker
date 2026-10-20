import { createHash } from "node:crypto";
const MAX_ENTRIES = 500;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_READ_BYTES = 32 * 1024 * 1024;

// Recover complete entries only, never guess the truncated final measurement.
export function recoverHistory(text) {
  const match = /"entries"\s*:\s*\[/.exec(text);
  if (!match) throw new Error("Unknown history format; original data was left unchanged.");
  let header;
  try {
    header = JSON.parse(text.slice(0, match.index) + '"entries":[]}');
  } catch {
    throw new Error("History header cannot be recovered; original data was left unchanged.");
  }
  if (!["Custom API Response", "Home Assistant Entities"].includes(header.profile)) throw new Error("Unknown history profile; original data was left unchanged.");
  const entries = [];
  let start = -1,
    depth = 0,
    quoted = false,
    escaped = false;
  for (let i = match.index + match[0].length; i < text.length; i++) {
    const ch = text[i];
    if (start < 0) {
      if (/[\s,]/.test(ch)) continue;
      if (ch !== "{") {
        if (ch === "]" && /^\]\s*$/.test(text.slice(i))) break;
        throw new Error("History contains ambiguous corruption; original data was left unchanged.");
      }
      start = i;
      depth = 1;
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;else if (ch === "\\") escaped = true;else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;else if (ch === "{" || ch === "[") depth++;else if (ch === "}" || ch === "]") {
      if (--depth === 0) {
        let entry;
        try {
          entry = JSON.parse(text.slice(start, i + 1));
        } catch {
          throw new Error("History contains a malformed complete entry; original data was left unchanged.");
        }
        if (!entry || !Number.isFinite(Date.parse(entry.captured_at)) || !(Object.hasOwn(entry, "body") || Object.hasOwn(entry, "measurements"))) throw new Error("History contains an unknown entry; original data was left unchanged.");
        entries.push(entry);
        start = -1;
      }
    }
  }
  if (!entries.length) throw new Error("No complete history entries could be recovered; original data was left unchanged.");
  return {
    ...header,
    entries
  };
}
async function immutableCopy(fetch, url, body, type) {
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Type": type,
      "If-None-Match": "*"
    },
    body
  });
  if (response.status === 412) {
    const existing = await fetch(url);
    if (!existing.ok || (await existing.text()) !== body) throw new Error("History backup collision.");
  } else if (!response.ok) throw new Error(`History backup failed (${response.status}); original data was left unchanged.`);
}
export async function readHistory(fetch, url) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json"
    }
  });
  if (response.status === 404) return {
    value: null,
    etag: null,
    absent: true
  };
  if (!response.ok) throw new Error(`History could not be loaded (${response.status}).`);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.length;
      if (bytes > MAX_READ_BYTES) {
        await reader.cancel();
        throw new Error("History exceeds 32 MiB; archive it before continuing.");
      }
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const etag = response.headers.get("etag");
  if (!etag || etag.startsWith("W/")) throw new Error("History requires a strong ETag for safe updates.");
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 24);
    await immutableCopy(fetch, `${url}.backup-${suffix}.txt`, raw, "text/plain;charset=utf-8");
    value = recoverHistory(raw);
    return {
      value,
      etag,
      raw,
      recovered: true
    };
  }
  if (!value || !Array.isArray(value.entries)) throw new Error("Unknown history format; original data was left unchanged.");
  return {
    value,
    etag,
    raw
  };
}
export async function appendHistory(fetch, url, header, entry, { idempotencyField } = {}) {
  const old = await readHistory(fetch, url);
  if (idempotencyField && entry[idempotencyField] && old.value?.entries?.some(previous => previous[idempotencyField] === entry[idempotencyField])) return { recovered: false, archived: 0, duplicate: true };
  const entries = [...(old.value?.entries || []), entry];
  const metadata = {
    ...old.value,
    ...header
  };
  const archived = [];
  let size = Buffer.byteLength(JSON.stringify({
    ...metadata,
    entries: []
  })) + entries.reduce((sum, e) => sum + Buffer.byteLength(JSON.stringify(e)) + 1, 0);
  let offset = 0;
  while (entries.length - offset > 1 && (entries.length - offset > MAX_ENTRIES || size > MAX_BYTES)) {
    const oldEntry = entries[offset++];
    archived.push(oldEntry);
    size -= Buffer.byteLength(JSON.stringify(oldEntry)) + 1;
  }
  entries.splice(0, offset);
  if (archived.length) {
    const body = JSON.stringify({
      ...metadata,
      entries: archived
    }, null, 2);
    const suffix = createHash("sha256").update(body).digest("hex").slice(0, 24);
    await immutableCopy(fetch, `${url}.archive-${suffix}.json`, body, "application/json");
  }
  const body = JSON.stringify({
    ...metadata,
    entries
  }, null, 2);
  if (Buffer.byteLength(body) > 4 * 1024 * 1024) throw new Error("A single history entry exceeds the storage limit.");
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(old.absent ? {
        "If-None-Match": "*"
      } : {
        "If-Match": old.etag
      })
    },
    body
  });
  if (response.status === 412) throw new Error("History changed concurrently. It was not overwritten; retry the synchronization.");
  if (!response.ok) throw new Error(`History could not be saved (${response.status}).`);
  return {
    recovered: Boolean(old.recovered),
    archived: archived.length
  };
}
