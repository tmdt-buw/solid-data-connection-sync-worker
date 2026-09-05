// Read-only deployment smoke test. No authentication and no Pod data are logged.
const base = new URL(process.argv[2] || "https://solid-dataspace-test.tmdt.info");
if (!["https:", "http:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
  throw new Error("Provide an HTTP(S) origin or worker base URL without credentials.");
}
const worker = `${base.href.replace(/\/+$/, "")}${base.pathname === "/" ? "/sync-worker" : ""}`;
async function read(path) {
  const response = await fetch(`${worker}${path}`, { signal: AbortSignal.timeout(15000), cache: "no-store", credentials: "omit" });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}. Check the deployed worker image and proxy target.`);
  return response.json();
}
try {
  const [cache, tours] = await Promise.all([read("/public-cache/health"), read("/environmental/scenario/shared")]);
  for (const capability of ["shared-tours-v2", "public-monitoring-cache-v1", "public-catalog-cache-v1"]) {
    if (!cache.capabilities?.includes(capability)) throw new Error(`Worker lacks ${capability}; update its image.`);
  }
  if (tours.schemaVersion !== 2) throw new Error("Shared tour schema is incompatible.");
  console.log(`Worker ${cache.version}: all required endpoints available.`);
  console.log(`Public cache enabled: ${cache.enabled}. Monitoring sources: ${cache.monitoring.available}/${cache.monitoring.total}. Catalog registries: ${cache.catalog.available}/${cache.catalog.total}.`);
  console.log(`Shared tours: ${tours.status}; routes: ${Array.isArray(tours.routes) ? tours.routes.length : 0}.`);
  if (!cache.enabled || cache.monitoring.available === 0 || cache.catalog.available === 0) {
    throw new Error("Cache is disabled, warming up, or cannot read configured sources. Retry after the initial refresh and check worker configuration.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
