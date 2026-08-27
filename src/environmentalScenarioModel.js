import { createHash } from "node:crypto";

const MAX_COORDINATE_POINTS = 20_000;
const MAX_ACTIVITIES = 100;
export const MAX_PUBLIC_ENVIRONMENTAL_ROUTES = 100;
export const MAX_PUBLIC_ENVIRONMENTAL_COORDINATES = 20_000;
const WALKING_STEP_LENGTH_METERS = 0.75;
const ALLOWED_DURATION_SOURCES = new Set([
  "osrm",
  "gpx",
  "default-speed",
]);
const DERIVATION_MODEL = "solid-tours-demo-v1";

export class InvalidEnvironmentalScenarioError extends Error {
  constructor(code = "invalid-scenario-data") {
    super("Environmental scenario data is invalid.");
    this.name = "InvalidEnvironmentalScenarioError";
    this.code = code;
  }
}

const invalid = (code) => {
  throw new InvalidEnvironmentalScenarioError(code);
};

const finiteNumber = (value, code) => {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(code);
  return value;
};

const rounded = (value, digits) => Number(value.toFixed(digits));

const radians = (degrees) => (degrees * Math.PI) / 180;

export function haversineMeters(left, right) {
  const [leftLon, leftLat] = left;
  const [rightLon, rightLat] = right;
  const deltaLat = radians(rightLat - leftLat);
  const deltaLon = radians(rightLon - leftLon);
  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(radians(leftLat)) *
      Math.cos(radians(rightLat)) *
      Math.sin(deltaLon / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const normalizeCoordinate = (coordinate) => {
  if (!Array.isArray(coordinate) || coordinate.length !== 2) {
    invalid("invalid-coordinate");
  }
  const longitude = finiteNumber(coordinate[0], "invalid-coordinate");
  const latitude = finiteNumber(coordinate[1], "invalid-coordinate");
  if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) {
    invalid("invalid-coordinate");
  }
  return [rounded(longitude, 6), rounded(latitude, 6)];
};

function normalizeGeometry(geometry, coordinateBudget = { count: 0 }) {
  if (
    !geometry ||
    geometry.type !== "MultiLineString" ||
    !Array.isArray(geometry.coordinates) ||
    !geometry.coordinates.length
  ) {
    invalid("invalid-geometry");
  }

  let distanceMeters = 0;
  const coordinates = geometry.coordinates.map((segment) => {
    if (!Array.isArray(segment) || segment.length < 2) {
      invalid("invalid-geometry-segment");
    }
    coordinateBudget.count += segment.length;
    if (coordinateBudget.count > MAX_COORDINATE_POINTS) {
      invalid("too-many-coordinates");
    }

    const normalized = segment.map(normalizeCoordinate);
    for (let index = 1; index < normalized.length; index += 1) {
      distanceMeters += haversineMeters(normalized[index - 1], normalized[index]);
    }
    return normalized;
  });

  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    invalid("invalid-distance");
  }
  return { coordinates, distanceMeters };
}

function normalizeActivity(feature, coordinateBudget) {
  if (!feature || feature.type !== "Feature" || !feature.properties) {
    invalid("invalid-activity-feature");
  }
  const normalizedGeometry = normalizeGeometry(feature.geometry, coordinateBudget);
  return {
    track: {
      type: "MultiLineString",
      coordinates: normalizedGeometry.coordinates,
    },
    activitySummary: normalizeActivitySummary(
      feature.properties,
      normalizedGeometry.distanceMeters
    ),
    distanceMeters: normalizedGeometry.distanceMeters,
  };
}

const validCompletedDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
};

const withinTolerance = (actual, expected, absolute, ratio = 0.02) =>
  Math.abs(actual - expected) <= Math.max(absolute, Math.abs(expected) * ratio);

function normalizeActivitySummary(properties, calculatedDistanceMeters) {
  const activityType = properties.activityType;
  if (!new Set(["walking", "cycling"]).has(activityType)) {
    invalid("invalid-activity-type");
  }
  if (!validCompletedDate(properties.completedDate)) {
    invalid("invalid-completed-date");
  }

  const input = properties.activitySummary;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    invalid("missing-activity-summary");
  }
  if (!ALLOWED_DURATION_SOURCES.has(input.durationSource)) {
    invalid("invalid-duration-source");
  }
  if (input.derivationModel !== DERIVATION_MODEL) {
    invalid("invalid-derivation-model");
  }

  const declaredDistanceMeters = finiteNumber(
    input.distanceMeters,
    "invalid-declared-distance"
  );
  if (
    declaredDistanceMeters <= 0 ||
    !withinTolerance(
      declaredDistanceMeters,
      calculatedDistanceMeters,
      100,
      0.05
    )
  ) {
    invalid("distance-mismatch");
  }

  const activeMinutes = input.activeMinutes;
  if (
    !Number.isInteger(activeMinutes) ||
    activeMinutes <= 0 ||
    activeMinutes > 10_080 ||
    activeMinutes % 5 !== 0
  ) {
    invalid("invalid-active-minutes");
  }

  const distanceKm = calculatedDistanceMeters / 1000;
  const base = {
    activityType,
    completedDate: properties.completedDate,
    distanceKm: rounded(distanceKm, 1),
    activeMinutes,
  };

  if (activityType === "walking") {
    const expectedPace = activeMinutes / distanceKm;
    const declaredPace = finiteNumber(
      input.averagePaceMinutesPerKm,
      "invalid-average-pace"
    );
    if (declaredPace <= 0 || !withinTolerance(declaredPace, expectedPace, 0.2)) {
      invalid("pace-mismatch");
    }
    const expectedSteps =
      Math.round(calculatedDistanceMeters / WALKING_STEP_LENGTH_METERS / 100) * 100;
    if (
      !Number.isInteger(input.estimatedSteps) ||
      input.estimatedSteps <= 0 ||
      !withinTolerance(input.estimatedSteps, expectedSteps, 100)
    ) {
      invalid("steps-mismatch");
    }
    return {
      ...base,
      pace: { value: rounded(expectedPace, 1), unit: "min/km" },
      estimatedSteps: expectedSteps,
      notice: "derived-not-measured",
    };
  }

  const expectedSpeed = distanceKm / (activeMinutes / 60);
  const declaredSpeed = finiteNumber(
    input.averageSpeedKmh,
    "invalid-average-speed"
  );
  if (declaredSpeed <= 0 || !withinTolerance(declaredSpeed, expectedSpeed, 0.2)) {
    invalid("speed-mismatch");
  }
  return {
    ...base,
    pace: { value: rounded(expectedSpeed, 1), unit: "km/h" },
    notice: "derived-not-measured",
  };
}

export function parseEnvironmentalScenarioBundle(
  text,
  { scenarioRunId, maxBytes = 2_097_152 } = {}
) {
  if (
    typeof text !== "string" ||
    Buffer.byteLength(text, "utf8") > maxBytes
  ) {
    invalid("invalid-payload-size");
  }

  let bundle;
  try {
    bundle = JSON.parse(text);
  } catch {
    invalid("invalid-json");
  }
  if (!bundle || !bundle.properties) invalid("invalid-feature");

  let activities;
  if (bundle.type === "Feature") {
    const properties = bundle.properties;
    if (
      properties.schemaVersion !== "2.0" ||
      properties.source !== "solid-tours" ||
      properties.scenarioRunId !== scenarioRunId
    ) {
      invalid("invalid-feature-contract");
    }
    activities = [normalizeActivity(bundle, { count: 0 })];
  } else if (bundle.type === "FeatureCollection") {
    const properties = bundle.properties;
    if (
      properties.schemaVersion !== "3.0" ||
      properties.source !== "solid-tours" ||
      properties.scenarioRunId !== scenarioRunId ||
      properties.donationScope !== "all-completed-activities" ||
      !Number.isInteger(properties.activityCount) ||
      !Array.isArray(bundle.features) ||
      properties.activityCount !== bundle.features.length ||
      bundle.features.length < 1 ||
      bundle.features.length > MAX_ACTIVITIES
    ) {
      invalid("invalid-feature-collection-contract");
    }
    const coordinateBudget = { count: 0 };
    activities = bundle.features.map((feature) =>
      normalizeActivity(feature, coordinateBudget)
    );
  } else {
    invalid("invalid-feature");
  }

  const fingerprint = createHash("sha256").update(text).digest("hex");
  const first = activities[0];

  return {
    fingerprint,
    activities,
    // Deprecated compatibility aliases for consumers that only understand the
    // original single-activity response. Bulk-aware consumers use activities[].
    track: first.track,
    activitySummary: first.activitySummary,
  };
}

export function scenarioRevision(scenarioRunId, fingerprint) {
  return createHash("sha256")
    .update(`${scenarioRunId}\n${fingerprint}`)
    .digest("hex");
}

const canonicalCoordinate = ([longitude, latitude]) => [
  rounded(longitude, 5),
  rounded(latitude, 5),
];

const compareSerialized = (left, right) => {
  const leftValue = JSON.stringify(left);
  const rightValue = JSON.stringify(right);
  if (leftValue < rightValue) return -1;
  if (leftValue > rightValue) return 1;
  return 0;
};

/**
 * Produces a stable, privacy-sanitised route representation for grouping.
 * Direction and MultiLineString segment order do not influence the result.
 */
export function canonicalizeEnvironmentalTrack(track) {
  if (
    !track ||
    track.type !== "MultiLineString" ||
    !Array.isArray(track.coordinates) ||
    !track.coordinates.length
  ) {
    invalid("invalid-geometry");
  }

  const lines = track.coordinates.map((line) => {
    if (!Array.isArray(line) || line.length < 2) invalid("invalid-geometry-segment");
    const deduplicated = [];
    for (const rawCoordinate of line) {
      const coordinate = canonicalCoordinate(normalizeCoordinate(rawCoordinate));
      const previous = deduplicated.at(-1);
      if (!previous || previous[0] !== coordinate[0] || previous[1] !== coordinate[1]) {
        deduplicated.push(coordinate);
      }
    }
    if (deduplicated.length < 2) invalid("invalid-geometry-segment");
    const reversed = [...deduplicated].reverse();
    return compareSerialized(deduplicated, reversed) <= 0
      ? deduplicated
      : reversed;
  });
  lines.sort(compareSerialized);
  const trackGeometry = { type: "MultiLineString", coordinates: lines };
  const routeKey = createHash("sha256")
    .update(JSON.stringify(lines))
    .digest("hex");
  return { routeKey, track: trackGeometry };
}

const average = (total, count, digits = 1) =>
  count ? rounded(total / count, digits) : 0;

/**
 * Aggregates already validated in-memory donor contributions. Identity and
 * source locations are intentionally consumed only as grouping keys and are
 * never copied into the public result.
 */
export function aggregateEnvironmentalContributions(
  contributions,
  { minDonorsPerRoute = 3 } = {}
) {
  const groups = new Map();
  for (const contribution of contributions || []) {
    const contributorKey = String(contribution?.contributorKey || "").trim();
    if (!contributorKey) continue;
    for (const activity of contribution.activities || []) {
      let canonical;
      try {
        canonical = canonicalizeEnvironmentalTrack(activity.track);
      } catch {
        // A route that collapses completely at five-decimal precision cannot
        // form a stable public group and is therefore suppressed.
        continue;
      }
      let group = groups.get(canonical.routeKey);
      if (!group) {
        group = {
          routeKey: canonical.routeKey,
          track: canonical.track,
          contributorKeys: new Set(),
          activityCount: 0,
          distanceMetersTotal: 0,
          walking: {
            count: 0,
            minutes: 0,
            distanceMeters: 0,
            estimatedSteps: 0,
            contributorKeys: new Set(),
          },
          cycling: {
            count: 0,
            minutes: 0,
            distanceMeters: 0,
            contributorKeys: new Set(),
          },
        };
        groups.set(canonical.routeKey, group);
      }
      const distanceMeters = Number(activity.distanceMeters);
      if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) continue;
      group.contributorKeys.add(contributorKey);
      group.activityCount += 1;
      group.distanceMetersTotal += distanceMeters;
      const summary = activity.activitySummary;
      if (summary?.activityType === "walking") {
        group.walking.contributorKeys.add(contributorKey);
        group.walking.count += 1;
        group.walking.minutes += summary.activeMinutes;
        group.walking.distanceMeters += distanceMeters;
        group.walking.estimatedSteps += summary.estimatedSteps;
      } else if (summary?.activityType === "cycling") {
        group.cycling.contributorKeys.add(contributorKey);
        group.cycling.count += 1;
        group.cycling.minutes += summary.activeMinutes;
        group.cycling.distanceMeters += distanceMeters;
      }
    }
  }

  const threshold = Math.max(1, Number(minDonorsPerRoute) || 3);
  return [...groups.values()]
    .filter(
      (group) =>
        group.contributorKeys.size >= threshold &&
        (group.walking.contributorKeys.size >= threshold ||
          group.cycling.contributorKeys.size >= threshold)
    )
    .sort((left, right) => left.routeKey.localeCompare(right.routeKey))
    .map((group) => {
      const walkingVisible = group.walking.contributorKeys.size >= threshold;
      const cyclingVisible = group.cycling.contributorKeys.size >= threshold;
      const walking = walkingVisible
        ? {
            activityCount: group.walking.count,
            averageActiveMinutes: average(
              group.walking.minutes,
              group.walking.count
            ),
            averagePace: {
              value: rounded(
                group.walking.minutes / (group.walking.distanceMeters / 1000),
                1
              ),
              unit: "min/km",
            },
            averageEstimatedSteps: Math.round(
              group.walking.estimatedSteps / group.walking.count / 100
            ) * 100,
          }
        : null;
      const cycling = cyclingVisible
        ? {
            activityCount: group.cycling.count,
            averageActiveMinutes: average(
              group.cycling.minutes,
              group.cycling.count
            ),
            averageSpeed: {
              value: rounded(
                (group.cycling.distanceMeters / 1000) /
                  (group.cycling.minutes / 60),
                1
              ),
              unit: "km/h",
            },
          }
        : null;
      const visibleContributors = new Set([
        ...(walkingVisible ? group.walking.contributorKeys : []),
        ...(cyclingVisible ? group.cycling.contributorKeys : []),
      ]);
      const visibleActivityCount =
        (walkingVisible ? group.walking.count : 0) +
        (cyclingVisible ? group.cycling.count : 0);
      const visibleDistanceMeters =
        (walkingVisible ? group.walking.distanceMeters : 0) +
        (cyclingVisible ? group.cycling.distanceMeters : 0);
      return {
        routeKey: group.routeKey,
        track: group.track,
        aggregate: {
          contributorCount: visibleContributors.size,
          activityCount: visibleActivityCount,
          distanceKm: rounded(
            visibleDistanceMeters / visibleActivityCount / 1000,
            1
          ),
          walking,
          cycling,
          notice: "derived-not-measured",
        },
      };
    });
}

export function aggregateRevision(routes) {
  return createHash("sha256").update(JSON.stringify(routes || [])).digest("hex");
}

export function aggregateGeometryRevision(routes) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        (routes || []).map(({ routeKey, track }) => ({ routeKey, track }))
      )
    )
    .digest("hex");
}

const publicTrackCoordinateCount = (track) =>
  Array.isArray(track?.coordinates)
    ? track.coordinates.reduce(
        (total, line) => total + (Array.isArray(line) ? line.length : 0),
        0
      )
    : 0;

/**
 * Applies the public API's hard output budget without ever truncating a route
 * geometry (which would invalidate its route key). Sorting before selection
 * makes the same aggregate set yield byte-stable output regardless of fetch
 * completion order.
 */
export function limitPublicEnvironmentalRoutes(
  routes,
  {
    maxRoutes = MAX_PUBLIC_ENVIRONMENTAL_ROUTES,
    maxCoordinates = MAX_PUBLIC_ENVIRONMENTAL_COORDINATES,
  } = {}
) {
  const routeLimit = Math.max(0, Math.floor(Number(maxRoutes) || 0));
  const coordinateLimit = Math.max(
    0,
    Math.floor(Number(maxCoordinates) || 0)
  );
  const ordered = [...(Array.isArray(routes) ? routes : [])].sort((left, right) => {
    const keyOrder = String(left?.routeKey || "").localeCompare(
      String(right?.routeKey || "")
    );
    return keyOrder || JSON.stringify(left).localeCompare(JSON.stringify(right));
  });
  const selected = [];
  let coordinateCount = 0;
  for (const route of ordered) {
    if (selected.length >= routeLimit) break;
    const routeCoordinates = publicTrackCoordinateCount(route?.track);
    if (
      routeCoordinates < 2 ||
      routeCoordinates > coordinateLimit - coordinateCount
    ) {
      continue;
    }
    selected.push(route);
    coordinateCount += routeCoordinates;
  }
  return selected;
}
