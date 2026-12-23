import {
  continueAsNew,
  proxyActivities,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { IntegrationsActivity } from '@gitroom/orchestrator/activities/integrations.activity';

// No attempt limit: an outage of any length, or an old worker that does not
// know the activity, delays a refresh and never ends the cycle. A definitive
// OAuth answer does not throw, and a deleted or flagged channel returns false.
const { refreshCycleState, refreshTokenForCycle } =
  proxyActivities<IntegrationsActivity>({
    startToCloseTimeout: '10 minute',
    retry: {
      // short at first: while an old pod still polls, it may take and fail
      // several attempts in a row (seen in the rollout rehearsal)
      initialInterval: '10 seconds',
      backoffCoefficient: 2,
      maximumInterval: '30 minutes',
    },
  });

// DappGo patch: the refresh cycle, second version. It is its own workflow type,
// not a patch of refreshTokenWorkflow, so a worker from before it (a rollout
// overlap, a rollback) cannot run it: that worker fails the workflow task and
// Temporal offers it again, and the cycle neither ends nor changes there.
// Cycles of the first type keep running their own code, untouched.
//
// Against the first version:
// - its activities take ids and return a flag and an expiry time, so no token
//   enters the history; a passing provider error is retried and never flags
//   the channel;
// - a token already expired when the cycle starts or wakes is refreshed now
//   instead of ending the cycle (one attempt: if the expiry did not move, the
//   cycle ends);
// - YouTube wakes hourly, so the cycle continues as new every 24 passes (or
//   when Temporal suggests it) to keep its history bounded.
const CYCLE_PASSES_PER_RUN = 24;
// DappGo patch: a provider that returns a lifetime of seconds must not be
// called every few seconds. No patch marker: Temporal does not compare a
// timer's length on replay, and a marker would stop 08b165ea (the rollback
// target) from replaying a cycle that ran on this code.
const MIN_SLEEP_MS = 60_000;

export async function refreshTokenWorkflowV2({
  organizationId,
  integrationId,
}: {
  integrationId: string;
  organizationId: string;
}) {
  let passes = 0;
  while (true) {
    const { live, expiresAt } = await refreshCycleState(integrationId, organizationId);
    if (!live) {
      return false;
    }

    const left = expiresAt - Date.now();
    if (left <= 0) {
      await refreshTokenForCycle(integrationId, organizationId);
      const after = await refreshCycleState(integrationId, organizationId);
      if (!after.live || after.expiresAt <= Date.now()) {
        return false;
      }
      continue;
    }

    await sleep(Math.max(left, MIN_SLEEP_MS));

    // false: while we were sleeping the channel was deleted or flagged, or its
    // refresh token is dead. The next pass reads the state and ends the cycle.
    await refreshTokenForCycle(integrationId, organizationId);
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
