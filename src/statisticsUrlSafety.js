import { isIP } from "node:net";

export class UnsafeStatisticsUrlError extends Error {
  constructor() {
    super("Statistics resource reference is not allowed.");
    this.name = "UnsafeStatisticsUrlError";
  }
}

const isBlockedIpv4 = (hostname) => {
  const octets = hostname.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => value < 0 || value > 255)) {
    return true;
  }
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 88) ||
    (a === 192 && b === 0 && octets[2] === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && octets[2] === 100) ||
    (a === 203 && b === 0 && octets[2] === 113) ||
    a >= 224
  );
};

const firstIpv6Group = (hostname) => {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const first = normalized.split(":", 1)[0];
  return first ? Number.parseInt(first, 16) : 0;
};

const isBlockedIpv6 = (hostname) => {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  const first = firstIpv6Group(normalized);
  // Only globally routable unicast literals (2000::/3) are accepted.
  if ((first & 0xe000) !== 0x2000) return true;
  if (first === 0x2002 || /^2001:0(?:0{1,3})?:/.test(normalized)) return true;
  const groups = normalized.split(":");
  if (
    Number.parseInt(groups[0] || "0", 16) === 0x2001 &&
    Number.parseInt(groups[1] || "0", 16) === 0x0db8
  ) {
    return true;
  }
  return false;
};

const hasSafePathSegments = (pathname) => {
  for (const rawSegment of String(pathname || "").split("/")) {
    if (!rawSegment) continue;
    let segment = rawSegment;
    for (let pass = 0; pass < 8; pass += 1) {
      try {
        const decoded = decodeURIComponent(segment);
        if (decoded === segment) break;
        segment = decoded;
        if (pass === 7) return false;
      } catch {
        return false;
      }
    }
    if (segment.includes("\\") || segment.includes("\0")) {
      return false;
    }
    // Registry entry slugs contain encoded WebIDs and therefore encoded `/`
    // characters. They are safe as long as every decoded sub-segment remains
    // non-traversing; containment is still checked against the canonical URL.
    if (segment.split("/").some((part) => part === "." || part === "..")) {
      return false;
    }
  }
  return true;
};

export function parseSafeStatisticsHttpUrl(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (!hasSafePathSegments(url.pathname)) return null;

  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname) return null;
  const ipVersion = isIP(hostname);
  if (ipVersion === 4 && isBlockedIpv4(hostname)) return null;
  if (ipVersion === 6 && isBlockedIpv6(hostname)) return null;
  if (!ipVersion) {
    if (!hostname.includes(".")) return null;
    if (
      hostname === "localhost" ||
      [".localhost", ".local", ".internal", ".lan", ".home", ".test", ".invalid"].some((suffix) =>
        hostname.endsWith(suffix)
      )
    ) {
      return null;
    }
  }
  return url;
}

export const isSafeStatisticsHttpUrl = (value) =>
  Boolean(parseSafeStatisticsHttpUrl(value));

export function normalizeSafeStatisticsContainerUrl(value) {
  const url = parseSafeStatisticsHttpUrl(value);
  if (!url || url.search || url.hash) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

export function isStatisticsUrlWithinBase(value, baseUrl, { allowBase = false } = {}) {
  const candidate = parseSafeStatisticsHttpUrl(value);
  const base = parseSafeStatisticsHttpUrl(baseUrl);
  if (
    !candidate ||
    !base ||
    candidate.origin !== base.origin ||
    candidate.search ||
    base.search ||
    base.hash
  ) {
    return false;
  }
  const basePath = `${base.pathname.replace(/\/+$/, "")}/`;
  if (allowBase && candidate.pathname === basePath.slice(0, -1)) return true;
  return candidate.pathname.startsWith(basePath);
}

export function requireSafeStatisticsHttpUrl(value) {
  const url = parseSafeStatisticsHttpUrl(value);
  if (!url) throw new UnsafeStatisticsUrlError();
  return url;
}
