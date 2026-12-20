/**
 * Workflow run and step logging utilities.
 * Handles persisting execution state to the database for debugging and monitoring.
 */

import { recordUsage } from "billing";
import { and, eq } from "drizzle-orm";

import logger from "lib/logger";
import { getDb } from "./index";
import { formatStoredError, redactSensitive } from "./redact";
import { workflowRunTable, workflowStepLogTable } from "./schema";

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
 * Park a running run while a collect step waits for its events. Records the
 * compute time used so far, since the wait itself is not compute. Returns
 * false when the run is no longer running (it was cancelled meanwhile)
 */
export async function markRunWaiting(
  runId: string,
  organizationId?: string,
): Promise<boolean> {
  const db = getDb();

  const [run] = await db
    .update(workflowRunTable)
    .set({ status: "waiting" as RunStatus })
    .where(
      and(
        eq(workflowRunTable.id, runId),
        eq(workflowRunTable.status, "running"),
      ),
    )
    .returning({ startedAt: workflowRunTable.startedAt });

  if (!run) return false;

  if (organizationId && run.startedAt) {
    const startedAt = run.startedAt.getTime();
    void recordUsage(
      "organization",
      organizationId,
      "compute_ms",
      Date.now() - startedAt,
      `compute-${runId}-${startedAt}`,
    );
  }

  return true;
}

/**
 * Move a waiting run back to running, at most once. Restarts its clock, so
 * the run's compute time and the stale run reaper count only the resumed
 * part. Returns null when the run is not waiting (cancelled, failed, or
 * already resumed)
 */
export async function claimWaitingRun(
  runId: string,
): Promise<{ workflowId: string | null } | null> {
  const db = getDb();

  const [run] = await db
    .update(workflowRunTable)
    .set({ status: "running" as RunStatus, startedAt: new Date() })
    .where(
      and(
        eq(workflowRunTable.id, runId),
        eq(workflowRunTable.status, "waiting"),
      ),
    )
    .returning({ workflowId: workflowRunTable.workflowId });

  return run ?? null;
}

/**
 * Mark a workflow run as completed successfully.
 */
export async function markRunComplete(
  runId: string,
  output?: unknown,
  organizationId?: string,
): Promise<void> {
  const db = getDb();

  await db
    .update(workflowRunTable)
    .set({
      status: "completed" as RunStatus,
      output: redactSensitive(output),
      completedAt: new Date(),
    })
    .where(eq(workflowRunTable.id, runId));

  if (organizationId) {
    const [run] = await db
      .select({ startedAt: workflowRunTable.startedAt })
      .from(workflowRunTable)
      .where(eq(workflowRunTable.id, runId));

    if (run?.startedAt) {
      const durationMs = Date.now() - run.startedAt.getTime();
      void recordUsage(
        "organization",
        organizationId,
        "compute_ms",
        durationMs,
        `compute-${runId}`,
      );
    } else {
      logger.warn("Cannot record compute_ms: run missing startedAt", {
        runId,
      });
    }
  }
}

/**
 * Mark a workflow run as failed.
 */
export async function markRunFailed(
  runId: string,
  error: Error | unknown,
  organizationId?: string,
): Promise<void> {
  const db = getDb();

  // Never store a credential: a failing step's error can embed its config
  const errorMessage = formatStoredError(error);

  await db
    .update(workflowRunTable)
    .set({
      status: "failed" as RunStatus,
      error: errorMessage,
      completedAt: new Date(),
    })
    .where(eq(workflowRunTable.id, runId));

  if (organizationId) {
    const [run] = await db
      .select({ startedAt: workflowRunTable.startedAt })
      .from(workflowRunTable)
      .where(eq(workflowRunTable.id, runId));

    if (run?.startedAt) {
      const durationMs = Date.now() - run.startedAt.getTime();
      void recordUsage(
        "organization",
        organizationId,
        "compute_ms",
        durationMs,
        `compute-${runId}`,
      );
    } else {
      logger.warn("Cannot record compute_ms: run missing startedAt", {
        runId,
      });
    }
  }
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
