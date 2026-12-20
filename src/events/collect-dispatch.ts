/**
 * Send the resumes for collects an event completed or found timed out.
 *
 * Matching an event takes a completed collect out of its pending list, so the
 * collected events exist only in this dispatch. A failed send therefore puts
 * the completion, events included, on the sweep list to be sent again rather
 * than losing it to a later timeout. Each resume is sent on its own, so one
 * failure never holds back the others
 */

import logger from "lib/logger";
import {
  removeCollectTimeout,
  scheduleCollectRetry,
} from "../dsl/collect-state";
import { collectResumePayload } from "./collect-resume";

import type { CompletedCollect, TimedOutCollect } from "../dsl/collect-state";
import type { TraceContext } from "../tracing/propagation";

type ResumePayload = ReturnType<typeof collectResumePayload>;

/** What sending collect resumes needs, injectable for tests */
type CollectDispatchDeps = {
  push: (payload: ResumePayload) => Promise<void>;
  scheduleRetry: typeof scheduleCollectRetry;
  removeTimeout: typeof removeCollectTimeout;
};

const defaultDeps = {
  scheduleRetry: scheduleCollectRetry,
  removeTimeout: removeCollectTimeout,
};

const errorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/**
 * Resume every run whose collect an event completed or found timed out
 */
export async function dispatchCollectOutcomes(
  {
    organizationId,
    completed,
    timedOut,
    traceContext,
  }: {
    organizationId: string;
    completed: CompletedCollect[];
    timedOut: TimedOutCollect[];
    traceContext?: () => TraceContext | undefined;
  },
  deps: Pick<CollectDispatchDeps, "push"> & Partial<CollectDispatchDeps>,
): Promise<void> {
  const { push, scheduleRetry, removeTimeout } = { ...defaultDeps, ...deps };

  for (const c of completed) {
    const resume = {
      runId: c.workflowRunId,
      organizationId,
      stepId: c.stepId,
      outcome: "completed" as const,
      collectedEvents: c.receivedEvents,
    };

    try {
      // The worker reloads the stored definition and continues the run
      await push(
        collectResumePayload({ ...resume, traceContext: traceContext?.() }),
      );
    } catch (err) {
      logger.warn("Failed to send collect completion, retrying later", {
        workflowRunId: c.workflowRunId,
        stepId: c.stepId,
        error: errorMessage(err),
      });

      try {
        await scheduleRetry({
          workflowRunId: c.workflowRunId,
          organizationId,
          stepId: c.stepId,
          outcome: "completed",
          collectedEvents: c.receivedEvents,
        });
      } catch (retryErr) {
        logger.error("Collect completion lost: it could not be retried", {
          workflowRunId: c.workflowRunId,
          stepId: c.stepId,
          error: errorMessage(retryErr),
        });
      }
    }

    // The collect is complete, so its timeout must never fire
    try {
      await removeTimeout({
        workflowRunId: c.workflowRunId,
        organizationId,
        stepId: c.stepId,
        correlationValue: c.correlationValue,
      });
    } catch (err) {
      logger.warn("Failed to remove a completed collect's deadline", {
        workflowRunId: c.workflowRunId,
        stepId: c.stepId,
        error: errorMessage(err),
      });
    }
  }

  // Resume timed-out workflows so they don't dangle
  for (const t of timedOut) {
    try {
      await push(
        collectResumePayload({
          runId: t.workflowRunId,
          organizationId,
          stepId: t.stepId,
          outcome: "timedOut",
          traceContext: traceContext?.(),
        }),
      );
    } catch (err) {
      // The collect's deadline is still on the sweep list, which resumes it
      logger.warn("Failed to send collect timeout, the sweeper resumes it", {
        workflowRunId: t.workflowRunId,
        stepId: t.stepId,
        error: errorMessage(err),
      });
    }
  }
}
