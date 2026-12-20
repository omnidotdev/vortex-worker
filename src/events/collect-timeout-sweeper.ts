/**
 * Collect Timeout Sweeper
 *
 * Resumes runs whose collect step passed its deadline without its events.
 * The event router only notices a timeout when a later event for the same
 * correlation value arrives, which may never happen, so this sweeps the
 * deadline index instead. Each deadline is claimed atomically, so with many
 * workers each timeout is dispatched once, and a resume for a collect that
 * already completed is a no-op
 */

import { getHatchet } from "lib/hatchet";
import logger from "lib/logger";
import {
  claimDueCollectTimeouts,
  removeCollect,
  scheduleCollectTimeout,
} from "../dsl/collect-state";
import { collectResumePayload } from "./collect-resume";
import { withTimeout } from "./withTimeout";

import type { CollectDeadline } from "../dsl/collect-state";

const SWEEP_INTERVAL_MS = 15 * 1_000;

/** Retry a failed timeout dispatch after this long */
const RETRY_DELAY_MS = 60 * 1_000;

/** Hard ceiling on one dispatch, as the event router uses */
const DISPATCH_TIMEOUT_MS = 15_000;

type ResumePayload = ReturnType<typeof collectResumePayload>;

/** What a sweep needs, injectable for tests */
type SweepDeps = {
  claimDue: () => Promise<CollectDeadline[]>;
  /** Drop the pending collect, so a late event cannot complete it */
  removePending: (deadline: CollectDeadline) => Promise<void>;
  dispatch: (payload: ResumePayload) => Promise<void>;
  /** Put a deadline back to retry a failed dispatch */
  reschedule: (deadline: CollectDeadline) => Promise<void>;
};

const defaultDeps: SweepDeps = {
  claimDue: () => claimDueCollectTimeouts(Date.now()),
  removePending: (d) =>
    removeCollect(
      d.organizationId,
      d.correlationValue,
      d.workflowRunId,
      d.stepId,
    ),
  dispatch: async (payload) => {
    await withTimeout(
      getHatchet().event.push("workflow:execute", payload),
      DISPATCH_TIMEOUT_MS,
      "dispatch:collect-timeout",
    );
  },
  reschedule: (d) => scheduleCollectTimeout(d, Date.now() + RETRY_DELAY_MS),
};

/**
 * Dispatch a timed out resume for every collect past its deadline
 */
export async function sweepCollectTimeouts(
  deps: SweepDeps = defaultDeps,
): Promise<void> {
  const due = await deps.claimDue();

  for (const deadline of due) {
    try {
      await deps.removePending(deadline);
    } catch (err) {
      logger.warn("Failed to remove timed out collect", {
        workflowRunId: deadline.workflowRunId,
        stepId: deadline.stepId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      await deps.dispatch(
        collectResumePayload({
          runId: deadline.workflowRunId,
          organizationId: deadline.organizationId,
          stepId: deadline.stepId,
          outcome: "timedOut",
        }),
      );

      logger.info("Collect step timed out, resuming workflow", {
        workflowRunId: deadline.workflowRunId,
        stepId: deadline.stepId,
      });
    } catch (err) {
      logger.warn("Failed to dispatch collect timeout, retrying later", {
        workflowRunId: deadline.workflowRunId,
        stepId: deadline.stepId,
        error: err instanceof Error ? err.message : String(err),
      });
      await deps.reschedule(deadline).catch(() => {});
    }
  }
}

let sweepInterval: ReturnType<typeof setInterval> | null = null;

/** Start sweeping collect timeouts */
export function startCollectTimeoutSweeper(): void {
  if (sweepInterval) return;

  sweepInterval = setInterval(() => {
    sweepCollectTimeouts().catch((err) => {
      logger.warn("Collect timeout sweep failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, SWEEP_INTERVAL_MS);
}

/** Stop sweeping collect timeouts */
export function stopCollectTimeoutSweeper(): void {
  if (!sweepInterval) return;

  clearInterval(sweepInterval);
  sweepInterval = null;
}
