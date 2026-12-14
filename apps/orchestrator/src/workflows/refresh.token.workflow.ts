import {
  continueAsNew,
  patched,
  proxyActivities,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { IntegrationsActivity } from '@gitroom/orchestrator/activities/integrations.activity';

const { getIntegrationsById, refreshToken, refreshTokenForCycle } =
  proxyActivities<IntegrationsActivity>({
    startToCloseTimeout: '10 minute',
    retry: {
      maximumAttempts: 3,
      backoffCoefficient: 1,
      initialInterval: '2 minutes',
    },
  });

// DappGo patch 'refresh-cycle-v2' (running cycles replay unchanged up to their
// next live step):
// - the cycle refreshes through its own activity (refreshTokenForCycle), which
//   returns only a boolean (no tokens in the history) and throws on a passing
//   provider error instead of flagging the channel;
// - a token already expired when the cycle starts or wakes is refreshed now
//   instead of ending the cycle (one attempt: if the expiry did not move, the
//   cycle ends as before);
// - YouTube wakes hourly, so the cycle continues as new every 24 passes (or
//   when Temporal suggests it) to keep its history bounded.
const CYCLE_PASSES_PER_RUN = 24;

export async function refreshTokenWorkflow({
  organizationId,
  integrationId,
}: {
  integrationId: string;
  organizationId: string;
}) {
  let passes = 0;
  while (true) {
    let integration = await getIntegrationsById(integrationId, organizationId);
    if (
      !integration ||
      integration.deletedAt ||
      integration.inBetweenSteps ||
      integration.refreshNeeded
    ) {
      return false;
    }

    const today = new Date();
    const endDate = new Date(integration.tokenExpiration);

    const minMax = Math.max(0, endDate.getTime() - today.getTime());
    if (!minMax) {
      if (!patched('refresh-cycle-v2')) {
        return false;
      }
      await refreshTokenForCycle(integration);
      const after = await getIntegrationsById(integrationId, organizationId);
      if (
        !after ||
        after.deletedAt ||
        after.inBetweenSteps ||
        after.refreshNeeded ||
        new Date(after.tokenExpiration).getTime() <= new Date().getTime()
      ) {
        return false;
      }
      continue;
    }

    await sleep(minMax as number);

    // while we were sleeping, the integration might have been deleted
    integration = await getIntegrationsById(integrationId, organizationId);
    if (
      !integration ||
      integration.deletedAt ||
      integration.inBetweenSteps ||
      integration.refreshNeeded
    ) {
      return false;
    }

    if (!patched('refresh-cycle-v2')) {
      await refreshToken(integration);
      continue;
    }

    await refreshTokenForCycle(integration);
    passes += 1;
    if (
      passes >= CYCLE_PASSES_PER_RUN ||
      workflowInfo().continueAsNewSuggested
    ) {
      return continueAsNew<typeof refreshTokenWorkflow>({
        organizationId,
        integrationId,
      });
    }
  }
}
