import { gunzip } from "node:zlib";
import { promisify } from "node:util";

const decompress = promisify(gunzip);

// maxOutputLength applies during inflation, before allocating an unbounded result.
// https://nodejs.org/api/zlib.html#class-options
export async function decodePublicDocument(bytes, contentType, maxDecodedBytes) {
  const compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const decoded = compressed ? await decompress(bytes, { maxOutputLength: maxDecodedBytes }) : bytes;
  if (decoded.length > maxDecodedBytes) throw new Error("Public source exceeds decoded size limit.");
  const body = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  if (compressed) {
    JSON.parse(body); // Never cache corrupt gzip JSON as a successful legacy source.
    contentType = "application/json";
  }
  return { body, contentType };
}
