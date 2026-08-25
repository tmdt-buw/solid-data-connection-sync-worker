import { createHash } from "node:crypto";

const MAX_COORDINATE_POINTS = 20_000;
const MAX_ACTIVITIES = 100;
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
