import { isStreamConnection } from './streamOptions.js';
import { fetchCustomApi } from "./customApi.js";
import { loadHomeAssistantEntities } from "./homeAssistant.js";
import {
  scopedParticipantFetch,
  loadCustomConnections,
  loadHomeAssistantConnections,
  saveCustomApiResponse,
  customObservationWindow,
  saveHomeAssistantEntitySnapshots,
} from "./solidConnections.js";

const isMissingConnectionError = (error) => {
  const status = error?.statusCode || error?.response?.status || error?.status;
  return status === 404;
};

const connectionLabel = (type, connection = {}) =>
  `${type} ${connection.name || connection.id || connection.endpoint || "connection"}`;

export async function syncParticipant(participant, authManager, store) {
  const startedAt = new Date().toISOString();
  store.updateState(participant.webId, {
    lastAttemptAt: startedAt,
    lastStatus: "running",
    lastError: "",
  });

  try {
    const result = await authManager.withFetch(participant, async (serviceFetch) => {
      const solidFetch = scopedParticipantFetch(participant.webId, serviceFetch);
      let homeAssistantConnections;
      let customConnections;
      try {
        [homeAssistantConnections, customConnections] = await Promise.all([
          loadHomeAssistantConnections(participant.webId, solidFetch),
          loadCustomConnections(participant.webId, solidFetch),
        ]);
      } catch (error) {
        if (isMissingConnectionError(error)) return { skipped: "no-connection" };
        throw error;
      }

      customConnections = customConnections.filter(connection => !isStreamConnection(connection));
      const hasHomeAssistantConnections = homeAssistantConnections?.length > 0;
      const hasCustomConnections = customConnections?.length > 0;
      if (!hasHomeAssistantConnections && !hasCustomConnections) {
        return { skipped: "no-connection" };
      }

      homeAssistantConnections = homeAssistantConnections.filter(c => c.options?.enabled !== false);
      customConnections = customConnections.filter(c => c.options?.enabled !== false);
      const activeHomeAssistantConnections = homeAssistantConnections.filter(
        (connection) => connection.selectedEntities?.length
      );
      if (!activeHomeAssistantConnections.length && !hasCustomConnections) {
        return { skipped: "no-selected-entities" };
      }

      let syncedCount = 0;
      const syncedDocuments = [];
      const errors = [];

      for (const connection of activeHomeAssistantConnections) {
        try {
          if (connection.loadError) throw new Error(connection.loadError);
          const allEntities = await loadHomeAssistantEntities(connection);
          const selected = new Set(connection.selectedEntities);
          const selectedEntities = allEntities.filter((entity) =>
            selected.has(entity.entityId)
          );

          if (!selectedEntities.length) {
            throw new Error(
              `No selected Home Assistant entities were returned for ${
                connection.id || connection.endpoint || "connection"
              }.`
            );
          }

          const result = await saveHomeAssistantEntitySnapshots(
            participant.webId,
            solidFetch,
            selectedEntities,
            {
              storageDocumentUrl: connection.storageDocumentUrl,
              dataModel: connection.dataModel,
            }
          );
          syncedCount += result?.count || 0;
          if (result?.documentUrl) syncedDocuments.push(result.documentUrl);
        } catch (error) {
          errors.push(
            `${connectionLabel("Home Assistant", connection)}: ${
              error?.message || String(error)
            }`
          );
        }
      }

      for (const connection of customConnections) {
        try {
          if (connection.loadError) throw new Error(connection.loadError);
          const window = connection.options?.storageMode === "observations" ? await customObservationWindow(participant.webId, solidFetch, connection) : null;
          const response = await fetchCustomApi(connection, { window });
          const result = await saveCustomApiResponse(
            participant.webId,
            solidFetch,
            connection,
            response
          );
          syncedCount += result?.count || 0;
          if (result?.documentUrl) syncedDocuments.push(result.documentUrl);
        } catch (error) {
          errors.push(
            `${connectionLabel("Custom API", connection)}: ${
              error?.message || String(error)
            }`
          );
        }
      }

      if (!syncedCount && errors.length) {
        throw new Error(errors.join(" | "));
      }

      return {
        count: syncedCount,
        documentUrls: syncedDocuments,
        errors,
      };
    });

    if (result?.skipped) {
      return store.updateState(participant.webId, {
        lastStatus: result.skipped,
        lastError: "",
        lastCount: 0,
      });
    }

    return store.updateState(participant.webId, {
      lastSuccessAt: new Date().toISOString(),
      lastStatus: result?.errors?.length ? "partial" : "success",
      lastError: result?.errors?.join(" | ") || "",
      lastCount: result?.count || 0,
    });
  } catch (error) {
    return store.updateState(participant.webId, {
      lastStatus: "failed",
      lastError: error?.message || String(error),
    });
  }
}
