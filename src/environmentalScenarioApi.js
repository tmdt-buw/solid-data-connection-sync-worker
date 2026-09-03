import { isValidStatisticsEventSourceId } from "./config.js";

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
