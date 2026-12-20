/**
 * Dispatch that resumes a run parked on a collect step.
 *
 * The resume rides on a top-level `resume` field, never in trigger data:
 * trigger data comes from webhook and API callers, so a marker there could
 * be forged to hijack an ordinary run. The dispatch carries no definition;
 * the worker reloads the workflow's stored one
 */

import type { TraceContext } from "../tracing/propagation";

/** How a collect step finished waiting */
export type CollectResume = {
  stepId: string;
  outcome: "completed" | "timedOut";
  /** Events that completed the collect, keyed by their expected name */
  collectedEvents?: Record<string, unknown>;
};

/** Build the `workflow:execute` payload that resumes a parked run */
export function collectResumePayload({
  runId,
  organizationId,
  stepId,
  outcome,
  collectedEvents,
  traceContext,
}: CollectResume & {
  runId: string;
  organizationId: string;
  traceContext?: TraceContext;
}) {
  const resume: CollectResume = {
    stepId,
    outcome,
    ...(collectedEvents && { collectedEvents }),
  };

  return {
    workflowId: `collect-resume-${runId}`,
    runId,
    organizationId,
    triggerData: {},
    resume,
    ...(traceContext && { traceContext }),
  };
}
