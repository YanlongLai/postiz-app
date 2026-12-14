import { patched, proxyActivities, sleep } from '@temporalio/workflow';
import { IntegrationsActivity } from '@gitroom/orchestrator/activities/integrations.activity';

const { getIntegrationsById, refreshToken } =
  proxyActivities<IntegrationsActivity>({
    startToCloseTimeout: '10 minute',
    retry: {
      maximumAttempts: 3,
      backoffCoefficient: 1,
      initialInterval: '2 minutes',
    },
  });

export async function refreshTokenWorkflow({
  organizationId,
  integrationId,
}: {
  integrationId: string;
  organizationId: string;
}) {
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
      // DappGo patch: a token that is already expired when the cycle starts
      // (or wakes late) is refreshed now instead of ending the cycle, which
      // left the channel without a refresh until its next publish. One
      // attempt: if the stored expiry did not move, the cycle ends as before.
      if (!patched('refresh-expired-token-now')) {
        return false;
      }
      await refreshToken(integration);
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

    await refreshToken(integration);
  }
}
