import {
  continueAsNew,
  proxyActivities,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { IntegrationsActivity } from '@gitroom/orchestrator/activities/integrations.activity';

const { getIntegrationsById, refreshTokenForCycle } =
  proxyActivities<IntegrationsActivity>({
    startToCloseTimeout: '10 minute',
    retry: {
      maximumAttempts: 3,
      backoffCoefficient: 1,
      initialInterval: '2 minutes',
    },
  });

// DappGo patch: the refresh cycle, second version. It is its own workflow type,
// not a patch of refreshTokenWorkflow, so a worker from before it (a rollout
// overlap, a rollback) cannot run it: that worker fails the workflow task and
// Temporal offers it again, and the cycle neither ends nor changes there.
// Cycles of the first type keep running their own code, untouched.
//
// Against the first version:
// - it refreshes through its own activity (refreshTokenForCycle), which returns
//   only a boolean (no new tokens in the history) and throws on a passing
//   provider error instead of flagging the channel;
// - a token already expired when the cycle starts or wakes is refreshed now
//   instead of ending the cycle (one attempt: if the expiry did not move, the
//   cycle ends);
// - YouTube wakes hourly, so the cycle continues as new every 24 passes (or
//   when Temporal suggests it) to keep its history bounded.
const CYCLE_PASSES_PER_RUN = 24;

type Channel = Awaited<ReturnType<IntegrationsActivity['getIntegrationsById']>>;
const stopped = (integration: Channel) =>
  !integration ||
  integration.deletedAt ||
  integration.inBetweenSteps ||
  integration.refreshNeeded;

export async function refreshTokenWorkflowV2({
  organizationId,
  integrationId,
}: {
  integrationId: string;
  organizationId: string;
}) {
  let passes = 0;
  while (true) {
    let integration = await getIntegrationsById(integrationId, organizationId);
    if (stopped(integration)) {
      return false;
    }

    const left = new Date(integration.tokenExpiration).getTime() - Date.now();
    if (left <= 0) {
      await refreshTokenForCycle(integration);
      const after = await getIntegrationsById(integrationId, organizationId);
      if (
        stopped(after) ||
        new Date(after.tokenExpiration).getTime() <= Date.now()
      ) {
        return false;
      }
      continue;
    }

    await sleep(left);

    // while we were sleeping, the integration might have been deleted
    integration = await getIntegrationsById(integrationId, organizationId);
    if (stopped(integration)) {
      return false;
    }

    await refreshTokenForCycle(integration);
    passes += 1;
    if (
      passes >= CYCLE_PASSES_PER_RUN ||
      workflowInfo().continueAsNewSuggested
    ) {
      return continueAsNew<typeof refreshTokenWorkflowV2>({
        organizationId,
        integrationId,
      });
    }
  }
}
