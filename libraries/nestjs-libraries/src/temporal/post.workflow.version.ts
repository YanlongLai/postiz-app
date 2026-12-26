// Activation is deliberately separate from installing new workflow/handlers.
// Do not import this process-env policy into deterministic workflow code.
// V113 is DappGo's story-receipt workflow and keeps that type name because
// production runs are open under it (upstream v2.31.0 reused the name for a
// different definition). V114 is upstream's v2.31.0 workflow plus the receipts.
export function selectedPostWorkflow():
  | 'postWorkflowV112'
  | 'postWorkflowV113'
  | 'postWorkflowDappgoV114' {
  const version = process.env.POSTIZ_WORKFLOW_VERSION;
  if (version === undefined || version === 'V112') return 'postWorkflowV112';
  if (version === 'V113') return 'postWorkflowV113';
  if (version === 'V114') return 'postWorkflowDappgoV114';
  throw new Error('POSTIZ_WORKFLOW_VERSION must be V112, V113 or V114');
}
