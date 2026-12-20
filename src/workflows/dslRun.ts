/**
 * The DSL run loop, apart from the Hatchet task that drives it, so parking a
 * run on a collect step and resuming it can be tested without an engine.
 *
 * A run executes its steps breadth-first. When a collect step parks the run,
 * the loop stops at once and hands back what the run needs to continue: the
 * steps still queued and the steps already run. The task saves that as a
 * checkpoint and marks the run waiting. A resume first claims the run in the
 * database, which only one resume can do, then takes the checkpoint, reloads
 * the workflow's stored definition, and continues from the steps after the
 * collect. Claiming first means a failed claim leaves the checkpoint in place,
 * so the resume can be tried again
 */

import { NotFoundError, ValidationError } from "lib/errors";
import {
  createExecutionContext,
  executeStep,
  findNextSteps,
} from "../dsl/executor";
import { isReactFlowFormat, reactFlowToDsl } from "../dsl/reactFlowToDsl";

import type { PendingCollect } from "../dsl/collect-state";
import type { RunCheckpoint } from "../dsl/run-checkpoint";
import type { ExecutionContext, Step, WorkflowDefinition } from "../dsl/types";
import type { CollectResume } from "../events/collect-resume";

type Log = (message: string) => void;

/**
 * Convert a stored definition to the DSL, auto-detecting the ReactFlow format
 * the editor saves, and map step names to step ids
 */
export function normalizeDefinition(
  definition: WorkflowDefinition | Record<string, unknown>,
  log: Log,
): { def: WorkflowDefinition; stepNameToId: Record<string, string> } {
  let stepNameToId: Record<string, string> = {};
  let converted = definition;

  // This enables workflows created in the UI to be executed via API/webhook
  if (isReactFlowFormat(definition)) {
    log("Converting ReactFlow format to DSL format");
    const rfDef = definition as {
      nodes: Array<{
        id: string;
        type?: string;
        data?: {
          stepName?: string;
          label?: string;
          integrationDefinitionId?: string;
          pluginId?: string;
        };
      }>;
      edges: unknown[];
    };

    // Build step name to node ID mapping
    // Generate step names for nodes that don't have them (backwards compatibility)
    const usedNames = new Set<string>();

    log(`Number of nodes: ${rfDef.nodes.length}`);
    for (const node of rfDef.nodes) {
      log(
        `Node: id=${node.id}, type=${node.type}, label=${node.data?.label}, stepName=${node.data?.stepName}`,
      );
      // Skip trigger nodes
      if (node.type === "triggerNode") {
        log("  -> Skipping trigger node");
        continue;
      }

      let stepName = node.data?.stepName;

      // Generate step name if missing
      if (!stepName) {
        // Use label, integration name, or fallback
        const baseName =
          node.data?.label ||
          (node.data?.integrationDefinitionId
            ? node.data.integrationDefinitionId.charAt(0).toUpperCase() +
              node.data.integrationDefinitionId.slice(1)
            : null) ||
          (node.data?.pluginId === "builtin:http" ? "HTTP Request" : null) ||
          "Step";

        // Ensure uniqueness
        stepName = baseName;
        let counter = 2;
        while (usedNames.has(stepName)) {
          stepName = `${baseName} ${counter}`;
          counter++;
        }
      }

      usedNames.add(stepName);
      stepNameToId[stepName] = node.id;
      log(`Step mapping: "${stepName}" -> ${node.id}`);
    }

    converted = reactFlowToDsl(
      rfDef.nodes as Parameters<typeof reactFlowToDsl>[0],
      rfDef.edges as Parameters<typeof reactFlowToDsl>[1],
    );
    log(
      `Converted definition steps: ${JSON.stringify((converted as WorkflowDefinition).steps.map((s) => ({ id: s.id, type: s.type })))}`,
    );
  }

  const def = converted as WorkflowDefinition;

  // If definition already has stepNameToId (from prior conversion), use it
  if (def.stepNameToId && Object.keys(def.stepNameToId).length > 0) {
    stepNameToId = def.stepNameToId;
  }

  return { def, stepNameToId };
}

/** Per-step callbacks the run loop reports to */
export type RunHooks = {
  log: Log;
  onStepStart: (step: Step) => Promise<void>;
  onStepComplete: (step: Step, result: unknown) => Promise<void>;
  onStepFailed: (step: Step, error: unknown) => Promise<void>;
};

export type RunOutcome =
  | { status: "completed" }
  | {
      status: "waiting";
      /** Collect step the run is parked on */
      stepId: string;
      waitFor: PendingCollect;
      /** Steps still queued, run after the collect resumes */
      queue: string[];
      visited: string[];
    };

/**
 * Run steps breadth-first from `queue` until none are left or a step parks
 * the run. A failing step is reported to `onStepFailed` and rethrown
 */
export async function runSteps(
  def: WorkflowDefinition,
  ctx: ExecutionContext,
  queue: Step[],
  visited: Set<string>,
  hooks: RunHooks,
): Promise<RunOutcome> {
  const pending = [...queue];

  while (pending.length > 0) {
    const step = pending.shift()!;

    if (visited.has(step.id)) continue;
    visited.add(step.id);

    hooks.log(`Executing step: ${step.id} (${step.type})`);
    await hooks.onStepStart(step);

    let executed: Awaited<ReturnType<typeof executeStep>>;
    try {
      executed = await executeStep(def, step, ctx);
    } catch (err) {
      await hooks.onStepFailed(step, err);
      throw err;
    }

    // The step completes when the run resumes, so stop here
    if (executed.waitFor) {
      hooks.log(`Step ${step.id} is waiting for events`);

      return {
        status: "waiting",
        stepId: step.id,
        waitFor: executed.waitFor,
        queue: pending.map((s) => s.id),
        visited: [...visited],
      };
    }

    await hooks.onStepComplete(step, executed.result);
    hooks.log(`Step ${step.id} completed`);

    pending.push(...executed.nextSteps);
  }

  return { status: "completed" };
}

/** The checkpoint to save for a run parked on a collect step */
export function checkpointFor(
  outcome: Extract<RunOutcome, { status: "waiting" }>,
  ctx: ExecutionContext,
): RunCheckpoint {
  return {
    workflowId: ctx.workflowId,
    runId: ctx.runId,
    // A parked collect always has an organization (it fails without one)
    organizationId: outcome.waitFor.organizationId ?? "",
    stepId: outcome.stepId,
    triggerData: ctx.triggerData,
    variables: ctx.variables,
    stepResults: ctx.stepResults,
    queue: outcome.queue,
    visited: outcome.visited,
  };
}

/** Run and workflow access a resume needs, injectable for tests */
export type ResumeStore = {
  /** Take the run's checkpoint for a step, at most once */
  takeCheckpoint: (
    runId: string,
    stepId: string,
  ) => Promise<RunCheckpoint | null>;
  /**
   * Atomically move a run waiting on `wait.stepId` back to running, only when
   * it belongs to `wait.organizationId`. Returns null when the run is not
   * waiting there (cancelled, failed, already resumed, or another
   * organization's)
   */
  claimWaitingRun: (
    runId: string,
    wait: { stepId: string; organizationId: string },
  ) => Promise<{ workflowId: string | null } | null>;
  loadWorkflow: (workflowId: string) => Promise<{
    organizationId: string;
    /** False once the workflow is turned off */
    isActive?: boolean;
    definition: WorkflowDefinition | Record<string, unknown>;
  } | null>;
};

/**
 * A resume failed after it claimed the run, so the run must be marked
 * failed instead of left waiting
 */
export class ClaimedResumeError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "ClaimedResumeError";
    this.original = original;
  }
}

export type ResumePlan = {
  def: WorkflowDefinition;
  stepNameToId: Record<string, string>;
  ctx: ExecutionContext;
  /** The collect step's final result */
  result: Record<string, unknown>;
  queue: Step[];
  visited: Set<string>;
};

/**
 * Prepare to continue a run parked on a collect step. Returns null when there
 * is nothing to resume: another resume already took the run, the run is no
 * longer waiting on this step, or it is another organization's. Throws
 * `ClaimedResumeError` when the run was claimed but cannot continue. Any
 * other error means the run was not claimed and its checkpoint is untouched,
 * so the resume can be retried
 */
export async function prepareCollectResume({
  runId,
  organizationId,
  resume,
  store,
  log,
}: {
  runId: string;
  organizationId: string;
  resume: CollectResume;
  store: ResumeStore;
  log: Log;
}): Promise<ResumePlan | null> {
  // Claim before taking the checkpoint: the claim can fail on a database
  // error, and the checkpoint must survive that for a retry
  const run = await store.claimWaitingRun(runId, {
    stepId: resume.stepId,
    organizationId,
  });
  if (!run) {
    log(
      `Run ${runId} is not waiting on step ${resume.stepId} in this organization, nothing to resume`,
    );
    return null;
  }

  try {
    const checkpoint = await store.takeCheckpoint(runId, resume.stepId);
    if (!checkpoint) {
      throw new NotFoundError(
        "The state this run saved while waiting is gone",
        { runId, stepId: resume.stepId },
      );
    }

    if (checkpoint.organizationId !== organizationId) {
      throw new ValidationError(
        "Resume does not belong to the run's organization",
        { runId },
      );
    }

    const workflow = run.workflowId
      ? await store.loadWorkflow(run.workflowId)
      : null;
    if (!workflow || workflow.organizationId !== checkpoint.organizationId) {
      throw new NotFoundError(
        "The workflow for this run was not found in its organization",
        { runId },
      );
    }

    if (workflow.isActive === false) {
      throw new ValidationError(
        "The workflow was turned off while this run was waiting",
        { runId },
      );
    }

    const { def, stepNameToId } = normalizeDefinition(workflow.definition, log);

    if (
      !def.steps.some((s) => s.id === resume.stepId && s.type === "collect")
    ) {
      throw new ValidationError(
        "The workflow no longer has the collect step this run was waiting on",
        { runId, stepId: resume.stepId },
      );
    }

    const ctx = createExecutionContext(
      checkpoint.workflowId,
      checkpoint.runId,
      checkpoint.triggerData,
      checkpoint.organizationId,
      stepNameToId,
    );
    ctx.variables = checkpoint.variables;
    ctx.stepResults = checkpoint.stepResults;

    const result = {
      status: resume.outcome,
      collectedEvents: resume.collectedEvents ?? {},
    };
    ctx.stepResults[resume.stepId] = result;

    const stepsById = new Map(def.steps.map((s) => [s.id, s]));
    const queued = checkpoint.queue
      .map((id) => stepsById.get(id))
      .filter((s): s is Step => s !== undefined);

    return {
      def,
      stepNameToId,
      ctx,
      result,
      // Breadth-first, as without the pause: steps queued before the collect
      // ran come first, then the collect's own next steps
      queue: [...queued, ...findNextSteps(def, resume.stepId)],
      visited: new Set(checkpoint.visited),
    };
  } catch (err) {
    throw new ClaimedResumeError(err);
  }
}

/**
 * Settle a resume that failed. A run the resume claimed cannot continue, so
 * it is failed. A resume that never claimed the run left its checkpoint in
 * place, so it is sent again later, a completion with its collected events
 */
export async function settleFailedResume(
  error: unknown,
  {
    runId,
    organizationId,
    resume,
  }: { runId: string; organizationId: string; resume: CollectResume },
  deps: {
    failRun: (error: ClaimedResumeError) => Promise<void>;
    scheduleRetry: (retry: {
      workflowRunId: string;
      organizationId: string;
      stepId: string;
      outcome: CollectResume["outcome"];
      collectedEvents?: Record<string, unknown>;
    }) => Promise<void>;
    log: Log;
  },
): Promise<void> {
  if (error instanceof ClaimedResumeError) {
    await deps.failRun(error);
    return;
  }

  try {
    await deps.scheduleRetry({
      workflowRunId: runId,
      organizationId,
      stepId: resume.stepId,
      outcome: resume.outcome,
      ...(resume.collectedEvents && {
        collectedEvents: resume.collectedEvents,
      }),
    });
    deps.log(
      `Resume of run ${runId} failed before it took the run, retrying later`,
    );
  } catch {
    // The run stays waiting, and the reaper fails it once it is past its
    // deadline
    deps.log(`Resume of run ${runId} failed and could not be retried`);
  }
}
