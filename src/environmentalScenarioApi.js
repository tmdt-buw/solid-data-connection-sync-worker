import { isValidStatisticsEventSourceId } from "./config.js";

export function isSharedEnvironmentalOriginAllowed(origin, allowedOrigins = []) {
  if (!origin) return true; // Same-origin GETs and non-browser public consumers.
  try {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin) return false;
    return allowedOrigins.includes(origin) ||
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

// Only this read-only aggregate route accepts local development origins. Never
// relax the origin guard for participant registration, status, or scoped feeds.
// https://expressjs.com/en/4x/api/
// https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS#access-control-allow-origin
export function registerSharedEnvironmentalScenarioRoute(app, scheduler, allowedOrigins = []) {
  app.get("/environmental/scenario/shared", (req, res) => {
    const origin = req.get("origin");
    res.set({
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.vary("Origin");
    if (!isSharedEnvironmentalOriginAllowed(origin, allowedOrigins)) {
      return res.status(403).json({ error: "Origin is not allowed." });
    }
    if (origin) res.set("Access-Control-Allow-Origin", origin);
    // No cookies, tokens, donor identities, or raw source documents are returned.
    return res.json(scheduler.getSharedPublicState());
  });
}

export function environmentalScenarioResponse(scheduler, rawDataspaceId) {
  if (
    rawDataspaceId === undefined ||
    rawDataspaceId === null ||
    rawDataspaceId === ""
  ) {
    return {
      status: 400,
      body: { error: "dataspaceId is required." },
    };
  }

  if (typeof rawDataspaceId !== "string") {
    return {
      status: 400,
      body: { error: "dataspaceId must be a single value." },
    };
  }

  const dataspaceId = rawDataspaceId.trim();
  if (!dataspaceId) {
    return {
      status: 400,
      body: { error: "dataspaceId is required." },
    };
  }
  if (!isValidStatisticsEventSourceId(dataspaceId)) {
    return {
      status: 400,
      body: { error: "dataspaceId is invalid." },
    };
  }
  if (!scheduler?.hasPublicDataspaceId?.(dataspaceId)) {
    return {
      status: 404,
      body: { error: "Dataspace partition was not found." },
    };
  }

  return {
    status: 200,
    body: scheduler.getPublicState(dataspaceId),
  };
}
