import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { Parser, Writer, DataFactory } from 'n3';
import { boundedRead, hash, targetUrl, writeImportResource } from './importStorage.js';

const compress = promisify(gzip), decompress = promisify(gunzip);
const MAX = 128 * 1024 * 1024;
export const GZIP_ERRORS = [
  'Compressed history is invalid. Existing data was retained.',
  'Compressed history differs from the original. Existing data was retained.',
  'History access rules could not be preserved. Existing data was retained.',
  'Gzip history cannot be disabled while existing readers use it.'
];
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}' : JSON.stringify(value);
export async function decodeHistory(bytes, maxBytes = MAX) {
  try {
    const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await decompress(bytes, { maxOutputLength: maxBytes }) : bytes;
    if (raw.length > maxBytes) throw Error();
    const rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (!Array.isArray(rows) || rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) throw Error();
    return { raw, rows };
  } catch { throw Error(GZIP_ERRORS[0]); }
}
function retainedPrefix(before, after) {
  if (before.length > after.length || before.some((r, i) => canonical(r) !== canonical(after[i]))) throw Error(GZIP_ERRORS[1]);
}
function aclUrl(response, resource) {
  const links = [...(response.headers.get('link') || '').matchAll(/<([^>]+)>\s*;\s*rel="?acl"?(?:\s*;[^,]*)?(?=,|$)/g)];
  if (links.length !== 1) throw Error(GZIP_ERRORS[2]);
  const url = new URL(links[0][1], resource).href;
  // This storage adapter deliberately supports the CSS sibling WAC layout only.
  // Unknown ACL layouts must be reviewed instead of guessing inherited access.
  if (url !== resource + '.acl') throw Error(GZIP_ERRORS[2]);
  return url;
}
async function readAcl(call, url) {
  const response = await call(url, { headers: { Accept: 'text/turtle' } });
  if (response.status === 404) return null;
  if (!response.ok) throw Error(GZIP_ERRORS[2]);
  const etag = response.headers.get('etag');
  if (!etag || etag.startsWith('W/')) throw Error(GZIP_ERRORS[2]);
  return { raw: await boundedRead(response, 1024 * 1024), etag };
}
async function accessPlan(call, source, response) {
  const from = aclUrl(response, source), to = from.replace(/\.json\.acl$/, '.json.gz.acl');
  if (to === from) throw Error(GZIP_ERRORS[2]);
  const prior = await readAcl(call, from), target = await readAcl(call, to);
  if (!prior) {
    // Sibling files inherit the same live container policy. Never remove a
    // pre-existing explicit policy to make this assumption true.
    if (target) throw Error(GZIP_ERRORS[2]);
    return { from, to, prior, target, body: null };
  }
  let quads;
  try { quads = new Parser({ baseIRI: from }).parse(prior.raw.toString('utf8')); } catch { throw Error(GZIP_ERRORS[2]); }
  const accessTo = 'http://www.w3.org/ns/auth/acl#accessTo';
  if (!quads.some(q => q.predicate.value === accessTo && q.object.value === source)) throw Error(GZIP_ERRORS[2]);
  const map = term => term.termType === 'NamedNode' && (term.value === source || term.value === from || term.value.startsWith(from + '#'))
    ? DataFactory.namedNode(term.value === source ? source + '.gz' : to + term.value.slice(from.length)) : term;
  const writer = new Writer({ format: 'N-Triples' });
  const mapped = quads.map(q => DataFactory.quad(map(q.subject), q.predicate, map(q.object), q.graph));
  writer.addQuads(mapped);
  const body = Buffer.from(await new Promise((resolve, reject) => writer.end((error, text) => error ? reject(error) : resolve(text))));
  if (target && !target.raw.equals(body)) {
    // A pre-existing destination may have independently managed restrictions.
    // Never broaden or replace those permissions as a side effect of importing.
    const keys = list => list.map(q => [q.subject, q.predicate, q.object, q.graph].map(t => JSON.stringify(t)).join(' ')).sort();
    let existing;
    try { existing = new Parser({ baseIRI: to }).parse(target.raw.toString('utf8')); } catch { throw Error(GZIP_ERRORS[2]); }
    if (JSON.stringify(keys(existing)) !== JSON.stringify(keys(mapped))) throw Error(GZIP_ERRORS[2]);
  }
  return { from, to, prior, target, body };
}

/** Gzip history plus a current JSON compatibility resource at the old URL.
 * Both are verified before the caller may advance its index/checkpoint.
 * JSON is written first, so an interrupted mirror is repaired from its full
 * retained history on retry, including runs without any new source readings.
 */
export async function writeGzipHistory(fetcher, base, operation, backupDir, signal) {
  if (!operation.path.endsWith('.json')) throw Error(GZIP_ERRORS[0]);
  const source = targetUrl(base, operation.path), destination = source + '.gz';
  const call = (url, init = {}) => fetcher(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000) });
  const original = await call(source, { headers: { Accept: 'application/json' } });
  if (!original.ok && original.status !== 404) throw Error(`Pod read returned HTTP ${original.status}.`);
  const previous = original.ok ? await decodeHistory(await boundedRead(original)) : null;
  const compressed = await call(destination, { headers: { Accept: 'application/gzip, application/x-gzip, application/octet-stream' } });
  if (!compressed.ok && compressed.status !== 404) throw Error(`Pod read returned HTTP ${compressed.status}.`);
  const compressedBefore = compressed.ok ? await boundedRead(compressed) : null;
  if (compressedBefore) {
    if (!previous) throw Error(GZIP_ERRORS[1]);
    const saved = await decodeHistory(compressedBefore);
    retainedPrefix(saved.rows, previous.rows);
  }
  if (operation.op !== 'append') {
    const next = await decodeHistory(operation.data);
    if (previous) retainedPrefix(previous.rows, next.rows);
  }
  let access = previous ? await accessPlan(call, source, original) : null;
  const { compression, ...plain } = operation;
  const jsonResult = await writeImportResource(fetcher, base, plain, backupDir, signal);
  const final = await call(source, { headers: { Accept: 'application/json' } });
  if (final.status === 404 && !previous && !jsonResult.changed) return jsonResult;
  if (!final.ok) throw Error(`Pod read returned HTTP ${final.status}.`);
  const after = await decodeHistory(await boundedRead(final));
  if (previous) retainedPrefix(previous.rows, after.rows);
  const etag = final.headers.get('etag');
  if (!etag || etag.startsWith('W/')) throw Error('Pod did not supply a strong ETag.');
  access ||= await accessPlan(call, source, final);
  // Establish matching explicit rights before publishing the new data file.
  if (access.body) {
    await writeImportResource(fetcher, base, { op: 'write', path: operation.path + '.gz.acl', type: 'text/turtle', data: access.body, expectedHash: access.target ? hash(access.target.raw) : null }, backupDir, signal);
  }
  const body = await compress(after.raw);
  const result = await writeImportResource(fetcher, base, { op: 'write', path: operation.path + '.gz', type: 'application/gzip', data: body, expectedHash: compressedBefore ? hash(compressedBefore) : null }, backupDir, signal);
  const verify = await call(destination, { headers: { Accept: 'application/gzip, application/x-gzip, application/octet-stream' } });
  if (!verify.ok || !(await decodeHistory(await boundedRead(verify))).raw.equals(after.raw)) throw Error('Pod write verification failed.');
  const current = await call(source, { method: 'HEAD' }), currentAcl = await readAcl(call, access.from);
  if (!current.ok || current.headers.get('etag') !== etag || (currentAcl?.etag || null) !== (access.prior?.etag || null)) throw Error('Pod resource changed concurrently; import stopped.');
  return { ...jsonResult, changed: jsonResult.changed || result.changed, compression: 'gzip', compressedPath: operation.path + '.gz', compressedBytes: body.length, originalBytes: after.raw.length, records: after.rows.length };
}
