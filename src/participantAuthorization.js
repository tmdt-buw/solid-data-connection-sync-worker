import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

export function assertionBody(body) { return createHash("sha256").update(JSON.stringify(body ?? {})).digest("hex"); }
export function createParticipantAuthorization({ keyFile = process.env.WORKER_ACCESS_KEY_FILE,
  readKey = () => readFileSync(keyFile), now = Date.now } = {}) {
  const seen = new Map();
  return (req, res, next) => {
    try {
      const raw = req.get("x-dataspace-assertion") || "";
      const signature = req.get("x-dataspace-signature") || "";
      if (raw.length > 12000 || !/^[a-f0-9]{64}$/.test(signature)) throw Error();
      const key = readKey();
      if (key.length < 32) throw Error();
      const expected = createHmac("sha256", key).update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw Error();
      const claim = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
      const time = now();
      for (const [id, expiry] of seen) if (expiry < time) seen.delete(id);
      if (!claim.webId?.startsWith("https://") || !/^[a-f0-9]{32}$/.test(claim.nonce) ||
        !Number.isSafeInteger(claim.expires) || claim.expires < time || claim.expires > time + 30000 || seen.has(claim.nonce) ||
        claim.method !== req.method || claim.path !== req.originalUrl ||
        claim.body !== assertionBody(req.body) || seen.size >= 10000) throw Error();
      seen.set(claim.nonce, claim.expires);
      const supplied = req.body?.webId || req.query?.webId;
      if (typeof supplied !== "string" || supplied !== claim.webId)
        return res.status(403).json({ error: "Only your own WebID can be managed." });
      req.authenticatedWebId = claim.webId;
      req.isProfileAdmin = claim.isProfileAdmin === true;
      next();
    } catch {
      return res.status(401).json({ error: "A verified Solid login is required." });
    }
  };
}
