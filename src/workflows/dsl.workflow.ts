import { CreateTaskWorkflow } from "@hatchet-dev/typescript-sdk/v1";
import { checkUsage, recordUsage } from "billing";
import { RUN_LIMIT_REACHED_MESSAGE } from "billing/runAdmission";
import { admitRuns } from "billing/runCap";
import { eq } from "drizzle-orm";

import logger from "lib/logger";
import { getDb } from "../db";
import { redactError } from "../db/redact";
import {
  claimWaitingRun,
  createWorkflowRun,
  logStepComplete,
  logStepFailed,
  logStepStart,
  markRunComplete,
  markRunFailed,
  markRunWaiting,
} from "../db/runLogger";
import { workflowRunTable, workflowTable } from "../db/schema";
import {
  registerCollect,
  scheduleCollectRetry,
  scheduleCollectTimeout,
} from "../dsl/collect-state";
import {
  createExecutionContext,
  findRootSteps,
  findTriggerStep,
} from "../dsl/executor";
import { saveCheckpoint, takeCheckpoint } from "../dsl/run-checkpoint";
import { publish } from "../events/publisher";
import {
  checkpointFor,
  normalizeDefinition,
  prepareCollectResume,
  runSteps,
  settleFailedResume,
} from "./dslRun";

import type { ExecutionContext, Step, WorkflowDefinition } from "../dsl/types";
import type { CollectResume } from "../events/collect-resume";
import type { ResumeStore, RunHooks, RunOutcome } from "./dslRun";

/**
 * Invert a stepNameToId map to get stepIdToName.
 */
function invertStepNameMap(
  stepNameToId: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, id] of Object.entries(stepNameToId)) {
    result[id] = name;
  }
  return result;
}

export interface DSLWorkflowInput {
  workflowId: string;
  runId: string;
  organizationId?: string;
  triggerData: Record<string, unknown>;
  /** Absent on a resume, which reloads the workflow's stored definition */
  definition?: WorkflowDefinition | Record<string, unknown>;
  /** Set when resuming a run parked on a collect step */
  resume?: CollectResume;
}

type TaskContext = { log: (message: string) => void };
type RunLogger = ReturnType<typeof logger.child>;

/** Resume access backed by the run table, the cache, and stored workflows */
const resumeStore: ResumeStore = {
  takeCheckpoint: (runId, stepId) => takeCheckpoint(runId, stepId),
  claimWaitingRun,
  loadWorkflow: async (workflowId) => {
    const [workflow] = await getDb()
      .select({
        organizationId: workflowTable.organizationId,
        isActive: workflowTable.isActive,
        definition: workflowTable.definition,
      })
      .from(workflowTable)
      .where(eq(workflowTable.id, workflowId))
      .limit(1);

    return workflow
      ? {
          organizationId: workflow.organizationId,
          isActive: workflow.isActive,
          definition: workflow.definition as Record<string, unknown>,
        }
      : null;
  },
};

/** Step callbacks that keep the run history, best-effort */
function runHooks({
  ctx,
  dbRunId,
  organizationId,
  stepIdToName,
  runLogger,
}: {
  ctx: TaskContext;
  dbRunId: string;
  organizationId?: string;
  stepIdToName: Record<string, string>;
  runLogger: RunLogger;
}): RunHooks {
  return {
    log: (message) => ctx.log(message),
    onStepStart: async (step) => {
      runLogger.debug("Executing step", {
        stepId: step.id,
        stepType: step.type,
      });

      // A DB failure should not abort the workflow
      try {
        await logStepStart(dbRunId, {
          stepId: step.id,
          // Fall back to the step type when the step has no name
          stepName: stepIdToName[step.id] || step.type,
          stepType: step.type,
          input: { type: step.type, name: step.name },
        });
      } catch (e) {
        runLogger.warn("Failed to log step start", { error: e });
      }
    },
    onStepComplete: async (step, result) => {
      try {
        await logStepComplete(dbRunId, step.id, result, organizationId);
      } catch (e) {
        runLogger.warn("Failed to log step complete", { error: e });
      }

      // Never log the result itself: it can hold customer data (e.g.
      // member emails) and is already kept in the run history via
      // logStepComplete
      runLogger.debug("Step completed", { stepId: step.id });
    },
    onStepFailed: async (step, stepError) => {
      // Scrub credentials before the error reaches the run record, the
      // failure event, the logs, or the engine's run history
      redactError(stepError);

      // A DB failure should not mask the real error
      try {
        await logStepFailed(dbRunId, step.id, stepError, organizationId);
      } catch (e) {
        runLogger.warn("Failed to log step failure", { error: e });
      }
      runLogger.error("Step failed", {
        stepId: step.id,
        error:
          stepError instanceof Error ? stepError.message : String(stepError),
      });
    },
  };
}

/**
 * Park a run on a collect step. The run's state is saved and the run marked
 * waiting before the collect is registered, so an event that arrives at once
 * always finds a run ready to resume. Returns false when the run was
 * cancelled meanwhile
 */
async function parkRun(
  dbRunId: string,
  outcome: Extract<RunOutcome, { status: "waiting" }>,
  execCtx: ExecutionContext,
  organizationId?: string,
): Promise<boolean> {
  // Resumes find the run by its record id
  const waitFor = { ...outcome.waitFor, workflowRunId: dbRunId };

  await saveCheckpoint(
    dbRunId,
    checkpointFor(outcome, execCtx),
    waitFor.timeout,
  );

  const parked = await markRunWaiting(
    dbRunId,
    { stepId: outcome.stepId, deadline: waitFor.timeout },
    organizationId,
  );
  if (!parked) {
    await takeCheckpoint(dbRunId, outcome.stepId);
    await closeCollectStep(
      dbRunId,
      outcome.stepId,
      new Error("The run stopped before this step could wait for events"),
    );
    return false;
  }

  try {
    await registerCollect(waitFor);
    await scheduleCollectTimeout(
      {
        workflowRunId: dbRunId,
        organizationId: waitFor.organizationId ?? "",
        stepId: waitFor.stepId,
        correlationValue: waitFor.correlationValue,
      },
      waitFor.timeout,
    );
  } catch (err) {
    // The run fails, so its saved state is of no use
    await takeCheckpoint(dbRunId, outcome.stepId).catch(() => null);
    await closeCollectStep(dbRunId, outcome.stepId, err, organizationId);
    throw err;
  }

  return true;
}

/**
 * Fail a collect step's log when its run stops without the step finishing,
 * so the step does not show as running forever. A DB failure is logged, not
 * thrown, so it never masks why the run stopped
 */
async function closeCollectStep(
  dbRunId: string,
  stepId: string,
  error: unknown,
  organizationId?: string,
): Promise<void> {
  try {
    await logStepFailed(dbRunId, stepId, error, organizationId);
  } catch (e) {
    logger.warn("Failed to close the collect step log", {
      runId: dbRunId,
      stepId,
      error: e,
    });
  }
}

/**
 * Run steps from `queue` until the run completes, fails, or parks on a
 * collect step, and record the result
 */
async function continueRun({
  ctx,
  dslDef,
  execCtx,
  queue,
  visited,
  dbRunId,
  stepIdToName,
  runLogger,
}: {
  ctx: TaskContext;
  dslDef: WorkflowDefinition;
  execCtx: ExecutionContext;
  queue: Step[];
  visited: Set<string>;
  dbRunId: string;
  stepIdToName: Record<string, string>;
  runLogger: RunLogger;
}) {
  const { workflowId, runId, organizationId } = execCtx;
  const hooks = runHooks({
    ctx,
    dbRunId,
    organizationId,
    stepIdToName,
    runLogger,
  });

  try {
    const outcome = await runSteps(dslDef, execCtx, queue, visited, hooks);

    if (outcome.status === "waiting") {
      const parked = await parkRun(dbRunId, outcome, execCtx, organizationId);
      runLogger.info(
        parked
          ? "Workflow waiting for events"
          : "Workflow cancelled before it could wait for events",
        { stepId: outcome.stepId },
      );

      return {
        workflowId,
        runId,
        dbRunId,
        status: parked ? "waiting" : "cancelled",
        waitingOn: outcome.stepId,
      };
    }

    // Mark run as complete, unless it was cancelled meanwhile
    const completed = await markRunComplete(
      dbRunId,
      execCtx.stepResults,
      organizationId,
    );
    runLogger.info(
      completed
        ? "Workflow execution completed"
        : "Workflow finished after its run was cancelled, keeping it cancelled",
      { completedSteps: Object.keys(execCtx.stepResults).length },
    );

    // Publish vortex.workflow.completed event (best-effort)
    if (organizationId && completed) {
      publish({
        type: "vortex.workflow.completed",
        source: "vortex-worker",
        subject: runId,
        organizationId,
        data: {
          workflowId,
          runId,
          dbRunId,
          completedSteps: Object.keys(execCtx.stepResults).length,
        },
      }).catch((err) => {
        runLogger.warn("Failed to publish workflow.completed event", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    return {
      workflowId,
      runId,
      dbRunId,
      completedSteps: Object.keys(execCtx.stepResults).length,
    };
  } catch (error) {
    redactError(error);

    // Mark run as failed, unless it was cancelled meanwhile
    const failed = await markRunFailed(dbRunId, error, organizationId);
    runLogger.error("Workflow execution failed", {
      error: error instanceof Error ? error.message : String(error),
      ...(failed ? {} : { keptStatus: "run was cancelled meanwhile" }),
    });

    // Publish vortex.workflow.failed event (best-effort)
    if (organizationId && failed) {
      publish({
        type: "vortex.workflow.failed",
        source: "vortex-worker",
        subject: runId,
        organizationId,
        data: {
          workflowId,
          runId,
          dbRunId,
          error: error instanceof Error ? error.message : String(error),
        },
      }).catch((err) => {
        runLogger.warn("Failed to publish workflow.failed event", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    throw error;
  }
}

/**
 * Continue a run parked on a collect step from the step after it. Any number
 * of resumes can arrive for one wait; only the first continues the run
 */
async function resumeCollectRun(
  input: DSLWorkflowInput,
  resume: CollectResume,
  ctx: TaskContext,
) {
  const { runId, organizationId } = input;
  if (!runId || !organizationId) {
    throw new Error("A resume needs the run and its organization");
  }

  const runLogger = logger.child({ runId, stepId: resume.stepId });

  let plan: Awaited<ReturnType<typeof prepareCollectResume>>;
  try {
    plan = await prepareCollectResume({
      runId,
      organizationId,
      resume,
      store: resumeStore,
      log: (message) => ctx.log(message),
    });
  } catch (error) {
    // Fail a run this resume claimed, so it is not left running forever, or
    // send a resume that never took the run again later
    await settleFailedResume(
      error,
      { runId, organizationId, resume },
      {
        failRun: async (claimed) => {
          redactError(claimed);
          await markRunFailed(runId, claimed, organizationId);
          // The collect step stopped waiting but the run cannot continue
          await closeCollectStep(runId, resume.stepId, claimed, organizationId);
        },
        scheduleRetry: (retry) => scheduleCollectRetry(retry),
        log: (message) => runLogger.warn(message),
      },
    );
    throw error;
  }

  if (!plan) return { runId, resumed: false };

  runLogger.info("Resuming workflow after collect step", {
    outcome: resume.outcome,
  });

  // The collect step completes now that it stopped waiting
  try {
    await logStepComplete(runId, resume.stepId, plan.result, organizationId);
  } catch (e) {
    runLogger.warn("Failed to log step complete", { error: e });
  }

  return continueRun({
    ctx,
    dslDef: plan.def,
    execCtx: plan.ctx,
    queue: plan.queue,
    visited: plan.visited,
    dbRunId: runId,
    stepIdToName: invertStepNameMap(plan.stepNameToId),
    runLogger,
  });
}

export const dslWorkflow = CreateTaskWorkflow({
  name: "dsl-workflow",
  description: "Universal DSL interpreter workflow",
  on: {
    event: "workflow:execute",
  },
  executionTimeout: "1800s",
  fn: async (rawInput, ctx) => {
    const input = rawInput as DSLWorkflowInput;

    if (input.resume) return resumeCollectRun(input, input.resume, ctx);

    const { workflowId, organizationId, triggerData, definition } = input;
    const runId = input.runId || ctx.workflowRunId();

    if (!definition) {
      throw new Error("Workflow definition is missing");
    }

    // Verify organization ownership before executing
    // workflowId may be a composite engineWorkflowId (event-<uuid>-<ts>)
    // so resolve the actual workflow UUID from the run table first
    if (organizationId && runId) {
      const db = getDb();
      const [run] = await db
        .select({ workflowId: workflowRunTable.workflowId })
        .from(workflowRunTable)
        .where(eq(workflowRunTable.id, runId))
        .limit(1);

      const resolvedWorkflowId = run?.workflowId;

      if (resolvedWorkflowId) {
        const [workflow] = await db
          .select({ organizationId: workflowTable.organizationId })
          .from(workflowTable)
          .where(eq(workflowTable.id, resolvedWorkflowId))
          .limit(1);

        if (workflow && workflow.organizationId !== organizationId) {
          throw new Error(
            "Workflow does not belong to the specified organization",
          );
        }
      }
    }

    // Extract correlation ID from trigger data
    const _requestId = triggerData._requestId as string | undefined;

    // Create child logger with run context for correlated logging
    const runLogger = logger.child({
      ...(_requestId && { requestId: _requestId }),
      workflowId,
      runId,
    });

    const { def: dslDef, stepNameToId } = normalizeDefinition(
      definition,
      (message) => ctx.log(message),
    );

    // Create execution context with step name mapping
    const execCtx = createExecutionContext(
      workflowId,
      runId,
      triggerData,
      organizationId,
      stepNameToId,
    );

    // Pre-execution billing check (defense-in-depth, API also checks)
    if (organizationId) {
      const usageCheck = await checkUsage(
        "organization",
        organizationId,
        "workflow_executions",
        1,
      );

      if (usageCheck && !usageCheck.allowed) {
        void recordUsage(
          "organization",
          organizationId,
          "rejected_executions",
          1,
        );
        throw new Error(
          `Plan limit reached: workflow executions (${usageCheck.currentUsage}/${usageCheck.limit}). Upgrade your plan to continue.`,
        );
      }
    }

    runLogger.info("Starting workflow execution");

    // Use the API-created run record if available, otherwise create one
    let dbRunId: string;
    if (input.runId) {
      // API already created the run, update it to "running"
      const db = getDb();
      await db
        .update(workflowRunTable)
        .set({ status: "running" as const, startedAt: new Date() })
        .where(eq(workflowRunTable.id, input.runId));
      dbRunId = input.runId;
    } else {
      // No pre-created run: this execution starts a new run, so it counts
      // against the workspace's monthly run cap like every other start
      if (
        organizationId &&
        !(await admitRuns({
          organizationId,
          workflowId,
          trigger: "dsl",
        }))
      ) {
        throw new Error(RUN_LIMIT_REACHED_MESSAGE);
      }

      dbRunId = await createWorkflowRun({
        workflowId,
        engineWorkflowId: "dsl-workflow",
        engineRunId: runId,
        input: { ...triggerData, _requestId },
      });
    }

    // Find trigger step or root steps for manual workflows
    const triggerStep = findTriggerStep(dslDef.steps);
    const initialSteps = triggerStep ? [triggerStep] : findRootSteps(dslDef);

    if (initialSteps.length === 0) {
      await markRunFailed(
        dbRunId,
        new Error("Workflow has no trigger step or root steps"),
        organizationId,
      );
      throw new Error("Workflow has no trigger step or root steps");
    }

    // Execute workflow starting from initial steps (BFS)
    return continueRun({
      ctx,
      dslDef,
      execCtx,
      queue: initialSteps,
      visited: new Set(),
      dbRunId,
      stepIdToName: invertStepNameMap(stepNameToId),
      runLogger,
    });
  },
});
