import { SECRET_PREFIX, openSourceSecret } from "./connectionSecrets.js";
import crypto from "node:crypto";

const algorithm = "aes-256-gcm";
const version = "v1";

const keyFromSecret = (secret) =>
  crypto.createHash("sha256").update(String(secret || "")).digest();

export function encryptForDatabase(value, secret) {
  const text = String(value || "");
  if (!text) return "";
  if (!secret) return `plain:${Buffer.from(text, "utf8").toString("base64")}`;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(algorithm, keyFromSecret(secret), iv);
  const encrypted = Buffer.concat([
    cipher.update(text, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    version,
    iv.toString("base64"),
    tag.toString("base64"),
    encrypted.toString("base64"),
  ].join(":");
}

export function decryptFromDatabase(value, secret) {
  const raw = String(value || "");
  if (!raw) return "";

  if (raw.startsWith("plain:")) {
    return Buffer.from(raw.slice("plain:".length), "base64").toString("utf8");
  }

  const [storedVersion, ivRaw, tagRaw, encryptedRaw] = raw.split(":");
  if (storedVersion !== version || !secret) return "";

  const decipher = crypto.createDecipheriv(
    algorithm,
    keyFromSecret(secret),
    Buffer.from(ivRaw, "base64")
  );
  decipher.setAuthTag(Buffer.from(tagRaw, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedRaw, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

const deriveDemoKey = (webId, name) =>
  `${webId || ""}|${name || "solid-dataspace"}|solid-dataspace-manager-demo`;

export function decryptManagerSecret(encryptedSecret, webId, name, endpoint) {
  if (!encryptedSecret) return "";
  if (encryptedSecret.startsWith(SECRET_PREFIX)) return openSourceSecret(encryptedSecret, webId, name, endpoint);
  const encoded = encryptedSecret.replace(/^demo-xor-v1:/, "");
  const encryptedBytes = Buffer.from(encoded, "base64");
  const keyBytes = Buffer.from(deriveDemoKey(webId, name), "utf8");
  const decrypted = Buffer.from(
    encryptedBytes.map((byte, index) => byte ^ keyBytes[index % keyBytes.length])
  );
  return decrypted.toString("utf8");
}
