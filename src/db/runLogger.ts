/**
 * Workflow run and step logging utilities.
 * Handles persisting execution state to the database for debugging and monitoring.
 */

import { recordUsage } from "billing";
import { and, eq, inArray } from "drizzle-orm";

import logger from "lib/logger";
import { getDb } from "./index";
import { formatStoredError, redactSensitive } from "./redact";
import {
  workflowRunTable,
  workflowStepLogTable,
  workflowTable,
} from "./schema";

type RunStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";
type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface CreateWorkflowRunParams {
  workflowId?: string;
  engineWorkflowId: string;
  engineRunId: string;
  input?: unknown;
}

export interface LogStepStartParams {
  stepId: string;
  stepName: string;
  stepType: string;
  input?: unknown;
}

/**
 * Create a new workflow run record.
 * Returns the database ID of the created run.
 */
export async function createWorkflowRun(
  params: CreateWorkflowRunParams,
): Promise<string> {
  const db = getDb();

  const [run] = await db
    .insert(workflowRunTable)
    .values({
      workflowId: params.workflowId || null,
      engineWorkflowId: params.engineWorkflowId,
      engineRunId: params.engineRunId,
      status: "running" as RunStatus,
      input: redactSensitive(params.input),
      startedAt: new Date(),
    })
    .returning({ id: workflowRunTable.id });

  return run.id;
}

/**
 * Log the start of a step execution.
 * Returns the database ID of the created step log.
 */
export async function logStepStart(
  runId: string,
  params: LogStepStartParams,
): Promise<string> {
  const db = getDb();

  const [stepLog] = await db
    .insert(workflowStepLogTable)
    .values({
      workflowRunId: runId,
      stepId: params.stepId,
      stepName: params.stepName,
      stepType: params.stepType,
      status: "running" as StepStatus,
      input: redactSensitive(params.input),
      startedAt: new Date(),
    })
    .returning({ id: workflowStepLogTable.id });

  return stepLog.id;
}

/**
 * Log successful completion of a step.
 */
export async function logStepComplete(
  runId: string,
  stepId: string,
  output: unknown,
  organizationId?: string,
): Promise<void> {
  const db = getDb();

  await db
    .update(workflowStepLogTable)
    .set({
      status: "completed" as StepStatus,
      output: redactSensitive(output),
      completedAt: new Date(),
    })
    .where(
      and(
        eq(workflowStepLogTable.workflowRunId, runId),
        eq(workflowStepLogTable.stepId, stepId),
      ),
    );

  if (organizationId) {
    void recordUsage(
      "organization",
      organizationId,
      "step_executions",
      1,
      `step-${runId}-${stepId}`,
    );
  }
}

/**
 * Log a step failure.
 */
export async function logStepFailed(
  runId: string,
  stepId: string,
  error: Error | unknown,
  organizationId?: string,
): Promise<void> {
  const db = getDb();

  // Never store a credential: a failing step's error can embed its config
  const errorMessage = formatStoredError(error);

  await db
    .update(workflowStepLogTable)
    .set({
      status: "failed" as StepStatus,
      error: errorMessage,
      completedAt: new Date(),
    })
    .where(
      and(
        eq(workflowStepLogTable.workflowRunId, runId),
        eq(workflowStepLogTable.stepId, stepId),
      ),
    );

  if (organizationId) {
    void recordUsage(
      "organization",
      organizationId,
      "step_executions",
      1,
      `step-${runId}-${stepId}`,
    );
  }
}

/**
 * Log a step as skipped (e.g., condition not met).
 * @knipignore Part of complete logging API
 */
export async function logStepSkipped(
  runId: string,
  stepId: string,
): Promise<void> {
  const db = getDb();

  await db
    .update(workflowStepLogTable)
    .set({
      status: "skipped" as StepStatus,
      completedAt: new Date(),
    })
    .where(
      and(
        eq(workflowStepLogTable.workflowRunId, runId),
        eq(workflowStepLogTable.stepId, stepId),
      ),
    );
}

/**
 * Idempotency key for the compute time of one stretch of a run, from when it
 * started or resumed until it parks, completes, or fails. A run that parks and
 * then fails before it waits (its collect could not register) reports the same
 * stretch twice; the shared key bills it once. Each resumed stretch starts at
 * its resume time, so it has its own key
 */
export const computeUsageKey = (runId: string, stretchStart: Date): string =>
  `compute-${runId}-${stretchStart.getTime()}`;

/** The columns that say when a run's current stretch began */
export type RunStretch = {
  startedAt: Date | null;
  waitingStepId: string | null;
  waitingUntil: Date | null;
};

/**
 * When the current stretch of a run began. `startedAt` stays the run's first
 * start. A resume records when the wait ended in `waitingUntil` and clears
 * `waitingStepId`, so a resumed run's stretch starts there. A run still
 * waiting (or failing while it parks) is in the stretch it parked from
 */
export const stretchStartedAt = (run: RunStretch): Date | null =>
  run.waitingStepId === null && run.waitingUntil !== null
    ? run.waitingUntil
    : run.startedAt;

/**
 * Statuses a run can still move on from. A cancelled, failed, or completed
 * run keeps its status, so a cancel that lands while the worker is still
 * running steps is not overwritten when the worker finishes
 */
const ACTIVE_RUN_STATUSES: RunStatus[] = ["running", "waiting"];

/**
 * Update a run only while it is in one of `from`, and return its stretch
 * columns as they were before the update, or null when the run is no longer
 * in `from`. The row is locked between the read and the update, so a
 * concurrent cancel either lands first (and this does nothing) or waits
 */
async function updateRunFrom(
  runId: string,
  from: RunStatus[],
  values: Partial<typeof workflowRunTable.$inferInsert>,
): Promise<RunStretch | null> {
  const db = getDb();

  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({
        startedAt: workflowRunTable.startedAt,
        waitingStepId: workflowRunTable.waitingStepId,
        waitingUntil: workflowRunTable.waitingUntil,
      })
      .from(workflowRunTable)
      .where(
        and(
          eq(workflowRunTable.id, runId),
          inArray(workflowRunTable.status, from),
        ),
      )
      .for("update");

    if (!run) return null;

    await tx
      .update(workflowRunTable)
      .set(values)
      .where(eq(workflowRunTable.id, runId));

    return run;
  });
}

/** Bill the compute time of the stretch that just ended */
function recordStretchCompute(
  runId: string,
  run: RunStretch,
  organizationId?: string,
): void {
  if (!organizationId) return;

  const stretchStart = stretchStartedAt(run);
  if (!stretchStart) {
    logger.warn("Cannot record compute_ms: run missing startedAt", { runId });
    return;
  }

  void recordUsage(
    "organization",
    organizationId,
    "compute_ms",
    Date.now() - stretchStart.getTime(),
    computeUsageKey(runId, stretchStart),
  );
}

/** The collect step a parked run waits on, and its deadline */
export type RunWait = {
  stepId: string;
  /** Absolute timestamp (ms) when the collect times out */
  deadline: number;
};

/**
 * Park a running run while a collect step waits for its events. Records the
 * step and the collect's deadline on the run, so the API's stale run reaper
 * can fail a run left waiting, and the compute time used so far, since the
 * wait itself is not compute. Returns false when the run is no longer running
 * (it was cancelled meanwhile)
 */
export async function markRunWaiting(
  runId: string,
  wait: RunWait,
  organizationId?: string,
): Promise<boolean> {
  const run = await updateRunFrom(runId, ["running"], {
    status: "waiting" as RunStatus,
    waitingStepId: wait.stepId,
    waitingUntil: new Date(wait.deadline),
  });

  if (!run) return false;

  recordStretchCompute(runId, run, organizationId);

  return true;
}

/**
 * Move a run waiting on `stepId` back to running, at most once. Only a run of
 * `organizationId`'s workflows can be claimed, so a resume from another
 * organization takes nothing. `startedAt` keeps the run's first start; the
 * resume time goes in `waitingUntil` (when the wait ended), which the run's
 * compute time and the stale run reaper count the resumed stretch from.
 * Returns null when the run is not waiting there (cancelled, failed, already
 * resumed, or waiting on another step)
 */
export async function claimWaitingRun(
  runId: string,
  { stepId, organizationId }: { stepId: string; organizationId: string },
): Promise<{ workflowId: string | null } | null> {
  const db = getDb();

  const [run] = await db
    .update(workflowRunTable)
    .set({
      status: "running" as RunStatus,
      waitingStepId: null,
      waitingUntil: new Date(),
    })
    .where(
      and(
        eq(workflowRunTable.id, runId),
        eq(workflowRunTable.status, "waiting"),
        eq(workflowRunTable.waitingStepId, stepId),
        inArray(
          workflowRunTable.workflowId,
          db
            .select({ id: workflowTable.id })
            .from(workflowTable)
            .where(eq(workflowTable.organizationId, organizationId)),
        ),
      ),
    )
    .returning({ workflowId: workflowRunTable.workflowId });

  return run ?? null;
}

/**
 * Mark a running or waiting run as completed. Returns false when the run
 * already left those statuses (it was cancelled or failed meanwhile), which
 * it then keeps
 */
export async function markRunComplete(
  runId: string,
  output?: unknown,
  organizationId?: string,
): Promise<boolean> {
  const run = await updateRunFrom(runId, ACTIVE_RUN_STATUSES, {
    status: "completed" as RunStatus,
    output: redactSensitive(output),
    completedAt: new Date(),
  });

  if (!run) return false;

  recordStretchCompute(runId, run, organizationId);

  return true;
}

/**
 * Mark a running or waiting run as failed. Returns false when the run already
 * left those statuses (it was cancelled or completed meanwhile), which it
 * then keeps
 */
export async function markRunFailed(
  runId: string,
  error: Error | unknown,
  organizationId?: string,
): Promise<boolean> {
  // Never store a credential: a failing step's error can embed its config
  const errorMessage = formatStoredError(error);

  const run = await updateRunFrom(runId, ACTIVE_RUN_STATUSES, {
    status: "failed" as RunStatus,
    error: errorMessage,
    completedAt: new Date(),
    waitingStepId: null,
    waitingUntil: null,
  });

  if (!run) return false;

  recordStretchCompute(runId, run, organizationId);

  return true;
}

/**
 * Mark a workflow run as cancelled.
 * @knipignore Part of complete logging API
 */
export async function markRunCancelled(runId: string): Promise<void> {
  const db = getDb();

  await db
    .update(workflowRunTable)
    .set({
      status: "cancelled" as RunStatus,
      completedAt: new Date(),
    })
    .where(eq(workflowRunTable.id, runId));
}
