#!/usr/bin/env node

import { config } from "../src/config.js";
import {
  LEGACY_STATISTICS_CONTAINER_URL,
  parseLegacyCleanupArgs,
  runLegacyStatisticsCleanup,
  validateLegacyCleanupRequest,
} from "../src/legacyStatisticsCleanup.js";
import { SolidAuthManager } from "../src/solidAuth.js";

const usage = `Usage:
  npm run statistics:cleanup-legacy
  node scripts/cleanup-legacy-statistics.js --execute --confirm=${LEGACY_STATISTICS_CONTAINER_URL}

The first command is an authenticated dry run. The second command deletes only
the exact legacy statistics-local container after recursively validating every
contained URL. No target URL can be supplied.`;

const printPlan = (plan) => {
  if (!plan.exists) {
    console.log(`Legacy container is already absent: ${plan.target}`);
    return;
  }
  console.log(`Validated deletion plan for ${plan.target}:`);
  for (const entry of plan.entries) {
    console.log(`  ${entry.kind.padEnd(9)} ${entry.url}`);
  }
  console.log(`${plan.entries.length} resource(s) including the root container.`);
};

async function main() {
  const args = parseLegacyCleanupArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage);
    return;
  }

  const runtime = {
    activeStatisticsBaseUrl: config.statistics.podBaseUrl,
    workerWebId: config.workerWebId,
    workerOidcIssuer: config.workerOidcIssuer,
    workerClientId: config.workerClientId,
    workerClientSecret: config.workerClientSecret,
  };
  // Refuse unsafe configuration or an inexact confirmation before OIDC login
  // causes any network request.
  validateLegacyCleanupRequest({
    execute: args.execute,
    confirmation: args.confirmation,
    runtime,
  });
  const auth = new SolidAuthManager();
  const result = await auth.runWithServiceFetch(
    (fetch) =>
      runLegacyStatisticsCleanup({
        fetch,
        execute: args.execute,
        confirmation: args.confirmation,
        runtime,
      }),
    { retryOnAuthError: true }
  );

  printPlan(result.plan);
  if (result.mode === "dry-run") {
    console.log("Dry run only: nothing was deleted.");
    console.log(
      `To execute: node scripts/cleanup-legacy-statistics.js --execute --confirm=${LEGACY_STATISTICS_CONTAINER_URL}`
    );
    return;
  }
  console.log(
    `Cleanup completed: ${result.deleted} deleted, ${result.alreadyMissing} already absent.`
  );
}

main().catch((error) => {
  console.error(`Legacy statistics cleanup refused or failed: ${error.message}`);
  process.exitCode = 1;
});
