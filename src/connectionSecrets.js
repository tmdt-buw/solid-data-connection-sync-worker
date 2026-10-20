import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
export const SECRET_PREFIX = "worker-aes-gcm-v1:";
function key(secret) {
  if (!secret || secret.length < 32) throw new Error("Connection encryption is not configured.");
  return createHash("sha256").update(`data-connection-v1|${secret}`).digest();
}
export function sealConnectionSecret(value, webId, name, secret = process.env.WORKER_DB_SECRET || process.env.SOLID_SYNC_WORKER_DB_SECRET) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  cipher.setAAD(Buffer.from(`${webId}|${name}`));
  const bytes = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return SECRET_PREFIX + [iv, cipher.getAuthTag(), bytes].map(x => x.toString("base64url")).join(".");
}
export function openConnectionSecret(value, webId, name, secret = process.env.WORKER_DB_SECRET || process.env.SOLID_SYNC_WORKER_DB_SECRET) {
  const parts = value.slice(SECRET_PREFIX.length).split(".");
  if (parts.length !== 3) throw new Error("Invalid encrypted connection secret.");
  try {
    const [iv, tag, bytes] = parts.map(x => Buffer.from(x, "base64url"));
    const cipher = createDecipheriv("aes-256-gcm", key(secret), iv);
    cipher.setAAD(Buffer.from(`${webId}|${name}`));
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(bytes), cipher.final()]).toString("utf8");
  } catch {
    throw new Error("Connection secret cannot be opened. Enter the credential again in this environment.");
  }
}
