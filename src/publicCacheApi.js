import { isSharedEnvironmentalOriginAllowed } from "./environmentalScenarioApi.js";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
const decompress = promisify(gunzip);

export function registerPublicCacheRoutes(app, scheduler, { version, allowedOrigins = [] } = {}) {
  // Express 4 does not forward rejected async handlers automatically.
  // https://expressjs.com/en/4x/guide/error-handling/
  const get = (path, handler) => app.get(path, (req, res, next) => {
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.vary("Origin");
    const origin = req.get("origin");
    if (!isSharedEnvironmentalOriginAllowed(origin, allowedOrigins)) {
      return res.status(403).json({ error: "Origin is not allowed." });
    }
    if (origin) res.set("Access-Control-Allow-Origin", origin);
    return Promise.resolve().then(() => handler(req, res)).catch(next);
  });
  get("/public-cache/health", (_req, res) => res.json({ schemaVersion: 1, version,
    capabilities: ["shared-tours-v2", "public-monitoring-cache-v1", "public-catalog-cache-v1"],
    ...scheduler.getHealth() }));
  get("/public-cache/monitoring", async (req, res) => {
    if (typeof req.query.source !== "string") return res.status(400).json({ error: "source must be a single URL." });
    if (!(scheduler.monitoringSource ? scheduler.monitoringSource(req.query.source) : scheduler.sources.includes(req.query.source))) return res.status(404).json({ error: "Source is not configured." });
    const doc = scheduler.getMonitoring(req.query.source);
    if (!doc) return res.status(503).json({ error: "Public source cache is not ready." });
    res.set({ "X-Cache-Updated-At": doc.updatedAt, "Access-Control-Expose-Headers": "X-Cache-Updated-At" });
    res.vary("Accept-Encoding");
    if (req.acceptsEncodings("gzip", "identity") === "gzip") {
      return res.type("application/json").set("Content-Encoding", "gzip").send(doc.compressedBody);
    }
    try {
      return res.type("application/json").send(await decompress(doc.compressedBody));
    } catch { return res.status(503).json({ error: "Public source cache is not ready." }); }
  });
  get("/public-cache/environmental-sources", async (req,res)=>{
    if(typeof req.query.registry!=="string"||(req.query.source!==undefined&&typeof req.query.source!=="string"))return res.status(400).json({error:"Invalid registry or source."});
    const key=req.query.registry.replace(/\/+$/,"")+"/";
    if(!scheduler.registries.some(r=>r.url.replace(/\/+$/,"")+"/"===key))return res.status(404).json({error:"Registry is not configured."});
    const snapshot=scheduler.getEnvironmentalSources(key);
    if(!snapshot)return res.status(503).json({error:"Catalog source cache is not ready."});
    if(req.query.source===undefined)return res.json({schemaVersion:2,registryUrl:key,updatedAt:snapshot.updatedAt,sources:snapshot.sources.map(s=>({...s,available:snapshot.documents.has(s.sourceUrl)}))});
    try {
      const doc=await scheduler.getEnvironmentalFile(key,req.query.source);
      if(!doc)return res.status(404).json({error:"File is not available in this registry catalog."});
      res.set('X-Source-URL',doc.downloadUrl);res.vary('Accept-Encoding');
      if(req.acceptsEncodings('gzip','identity')==='gzip')return res.type(doc.contentType).set('Content-Encoding','gzip').send(doc.compressedBody);
      return res.type(doc.contentType).send(await decompress(doc.compressedBody));
    } catch { return res.status(503).json({error:"Catalog file is currently unavailable."}); }
  });
  get("/public-cache/environmental", async (req, res) => {
    if (typeof req.query.registry !== "string" || (req.query.source !== undefined && typeof req.query.source !== "string")) return res.status(400).json({ error: "Invalid registry or source." });
    const key = req.query.registry.replace(/\/+$/, "") + "/";
    if (!scheduler.registries.some(r => r.url.replace(/\/+$/, "") + "/" === key)) return res.status(404).json({ error: "Registry is not configured." });
    const snapshot = scheduler.getEnvironmental(key);
    if (!snapshot) return res.status(503).json({ error: "Environmental catalog cache is not ready." });
    if (req.query.source === undefined) return res.json({ schemaVersion: 1, registryUrl: key, updatedAt: snapshot.updatedAt,
      sources: snapshot.sources.map(s => ({ ...s, available: snapshot.documents.has(s.sourceUrl) })) });
    const doc = snapshot.documents.get(req.query.source);
    if (!doc) return res.status(404).json({ error: "Source is not publicly available in this registry." });
    res.vary("Accept-Encoding");
    if (req.acceptsEncodings("gzip", "identity") === "gzip") return res.type("application/json").set("Content-Encoding", "gzip").send(doc.compressedBody);
    return res.type("application/json").send(await decompress(doc.compressedBody));
  });
  get("/public-cache/catalog", (req, res) => {
    if (typeof req.query.registry !== "string" ||
      (req.query.offset !== undefined && (typeof req.query.offset !== "string" || !/^\d{1,6}$/.test(req.query.offset))) ||
      (req.query.revision !== undefined && typeof req.query.revision !== "string")) {
      return res.status(400).json({ error: "Invalid registry, offset or revision." });
    }
    const key = `${req.query.registry.replace(/\/+$/, "")}/`;
    if (!scheduler.registries.some((r) => `${r.url.replace(/\/+$/, "")}/` === key)) {
      return res.status(404).json({ error: "Registry is not configured." });
    }
    const snapshot = scheduler.getCatalog(key);
    if (!snapshot) return res.status(503).json({ error: "Public catalog cache is not ready." });
    if (req.query.revision && req.query.revision !== snapshot.revision) {
      return res.status(409).json({ error: "Snapshot changed; restart pagination." });
    }
    const offset = Number(req.query.offset || 0);
    if (offset > snapshot.documents.length || (offset > 0 && !req.query.revision)) {
      return res.status(400).json({ error: "Invalid page offset or missing revision." });
    }
    const { documents, members, ...metadata } = snapshot;
    // Bounded pages; clients pin the revision so refreshes cannot mix snapshots.
    let end = offset;
    let bytes = 0;
    while (end < documents.length && end - offset < 20) {
      const size = Buffer.byteLength(documents[end].body);
      if (end > offset && bytes + size > 2 * 1024 * 1024) break;
      bytes += size;
      end++;
    }
    return res.json({ ...metadata, members: offset === 0 ? members : [],
      documents: documents.slice(offset, end), nextOffset: end < documents.length ? end : null });
  });
}
