/**
 * A collect step parks its run: no later step runs until the expected events
 * arrive or the collect times out. The resume reloads the workflow's stored
 * definition (the resume dispatch carries none) and continues from the step
 * after the collect, exactly once however many resumes are dispatched
 */

import { afterAll, describe, expect, it } from "bun:test";

import Redis from "iovalkey";

import { ValidationError } from "lib/errors";
import {
  claimDueCollectTimeouts,
  scheduleCollectTimeout,
} from "../dsl/collect-state";
import { createExecutionContext, executeStep } from "../dsl/executor";
import { saveCheckpoint, takeCheckpoint } from "../dsl/run-checkpoint";
import { collectResumePayload } from "../events/collect-resume";
import { sweepCollectTimeouts } from "../events/collect-timeout-sweeper";
import {
  checkpointFor,
  prepareCollectResume,
  runSteps,
} from "../workflows/dslRun";

import type { CollectDeadline } from "../dsl/collect-state";
import type { CheckpointCache } from "../dsl/run-checkpoint";
import type { Step, WorkflowDefinition } from "../dsl/types";
import type { ResumeStore } from "../workflows/dslRun";

const collectStep = {
  id: "wait-for-payment",
  type: "collect",
  name: "Wait for payment",
  position: { x: 0, y: 0 },
  collect: {
    events: [{ name: "paid", sourcePattern: "*", typePattern: "order.paid" }],
    correlationKey: "orderId",
    timeout: "5m",
    mode: "all",
  },
} as Step;

const noop = (id: string): Step =>
  ({ id, type: "noop", name: id, position: { x: 0, y: 0 } }) as Step;

const trigger = {
  id: "trigger",
  type: "trigger",
  name: "Trigger",
  position: { x: 0, y: 0 },
  trigger: { type: "manual" },
} as unknown as Step;

/** trigger -> collect -> after, plus a side branch queued behind the collect */
const definition = {
  version: "1.0",
  steps: [trigger, collectStep, noop("after"), noop("side")],
  edges: [
    { id: "e1", source: "trigger", target: "wait-for-payment" },
    { id: "e2", source: "trigger", target: "side" },
    { id: "e3", source: "wait-for-payment", target: "after" },
  ],
} as unknown as WorkflowDefinition;

const triggerData = { data: { orderId: "o-1" } };

const collectedEvents = { paid: { id: "evt-1", type: "order.paid" } };

const newContext = () =>
  createExecutionContext("wf-engine", "run-1", triggerData, "org-a");

/** Records which steps ran */
const recordingHooks = () => {
  const started: string[] = [];
  return {
    started,
    hooks: {
      log: () => {},
      onStepStart: async (step: Step) => {
        started.push(step.id);
      },
      onStepComplete: async () => {},
      onStepFailed: async () => {},
    },
  };
};

/** A Valkey stand-in with GETDEL semantics */
const memoryCache = (): CheckpointCache & { store: Map<string, string> } => {
  const store = new Map<string, string>();
  return {
    store,
    set: (async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    }) as never,
    getdel: (async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }) as never,
  };
};

/** A resume store over an in-memory run table and checkpoint cache */
const memoryResumeStore = (cache: CheckpointCache) => {
  const runs = new Map<string, { status: string; workflowId: string }>([
    ["run-1", { status: "waiting", workflowId: "wf-1" }],
  ]);
  const store: ResumeStore = {
    takeCheckpoint: (runId, stepId) => takeCheckpoint(runId, stepId, cache),
    claimWaitingRun: async (runId) => {
      const run = runs.get(runId);
      if (run?.status !== "waiting") return null;
      run.status = "running";
      return { workflowId: run.workflowId };
    },
    loadWorkflow: async (workflowId) =>
      workflowId === "wf-1"
        ? { organizationId: "org-a", definition: structuredClone(definition) }
        : null,
  };
  return { runs, store };
};

/** Run the workflow until it parks on the collect, and save its checkpoint */
const runUntilParked = async (cache: CheckpointCache) => {
  const ctx = newContext();
  const { started, hooks } = recordingHooks();
  const outcome = await runSteps(definition, ctx, [trigger], new Set(), hooks);

  if (outcome.status !== "waiting") throw new Error("run did not park");

  await saveCheckpoint(
    "run-1",
    checkpointFor(outcome, ctx),
    outcome.waitFor.timeout,
    cache,
  );

  return { ctx, started, outcome };
};

describe("a collect step pauses its run", () => {
  it("hands back no next steps and what to wait for", async () => {
    const { nextSteps, result, waitFor } = await executeStep(
      definition,
      collectStep,
      newContext(),
    );

    expect((result as { status: string }).status).toBe("waiting");
    expect(nextSteps).toEqual([]);
    expect(waitFor).toMatchObject({
      workflowRunId: "run-1",
      organizationId: "org-a",
      stepId: "wait-for-payment",
      correlationValue: "o-1",
    });
  });

  it("parks the run without running any later step", async () => {
    const { started, outcome } = await runUntilParked(memoryCache());

    expect(outcome.status).toBe("waiting");
    expect(started).toEqual(["trigger", "wait-for-payment"]);
    if (outcome.status !== "waiting") return;
    expect(outcome.stepId).toBe("wait-for-payment");
    // The side branch was queued behind the collect and waits with it
    expect(outcome.queue).toEqual(["side"]);
  });

  it("fails a collect nested in a block, which cannot park its run", async () => {
    const loop = {
      id: "loop",
      type: "loop",
      name: "Loop",
      position: { x: 0, y: 0 },
      loop: { type: "times", count: 1, body: ["wait-for-payment"] },
    } as unknown as Step;
    const def = {
      version: "1.0",
      steps: [loop, collectStep],
      edges: [
        {
          id: "e",
          source: "loop",
          target: "wait-for-payment",
          sourceHandle: "body",
        },
      ],
    } as unknown as WorkflowDefinition;

    const run = executeStep(def, loop, newContext());

    await expect(run).rejects.toBeInstanceOf(ValidationError);
    await expect(run).rejects.toThrow("main path");
  });
});

describe("resuming a parked run", () => {
  const completed = {
    stepId: "wait-for-payment",
    outcome: "completed" as const,
    collectedEvents,
  };

  it("reloads the stored definition and continues after the collect once", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { runs, store } = memoryResumeStore(cache);

    const plan = await prepareCollectResume({
      runId: "run-1",
      organizationId: "org-a",
      resume: completed,
      store,
      log: () => {},
    });

    expect(plan).not.toBeNull();
    if (!plan) return;
    expect(runs.get("run-1")?.status).toBe("running");
    expect(plan.ctx.workflowId).toBe("wf-engine");
    expect(plan.ctx.triggerData).toEqual(triggerData);
    expect(plan.ctx.stepResults["wait-for-payment"]).toMatchObject({
      status: "completed",
      collectedEvents,
    });

    const { started, hooks } = recordingHooks();
    const outcome = await runSteps(
      plan.def,
      plan.ctx,
      plan.queue,
      plan.visited,
      hooks,
    );

    expect(outcome.status).toBe("completed");
    expect(started).toEqual(["after", "side"]);
    expect(Object.keys(plan.ctx.stepResults).sort()).toEqual([
      "after",
      "side",
      "trigger",
      "wait-for-payment",
    ]);
  });

  it("ignores a second resume for the same wait", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { runs, store } = memoryResumeStore(cache);
    const resume = (outcome: "completed" | "timedOut") =>
      prepareCollectResume({
        runId: "run-1",
        organizationId: "org-a",
        resume: { ...completed, outcome },
        store,
        log: () => {},
      });

    const first = await resume("completed");
    // A redelivered completion and a late timeout both find nothing to resume
    const second = await resume("completed");
    const third = await resume("timedOut");

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(third).toBeNull();
    expect(runs.get("run-1")?.status).toBe("running");
  });

  it("continues after the collect with a timed out result on timeout", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { store } = memoryResumeStore(cache);

    const plan = await prepareCollectResume({
      runId: "run-1",
      organizationId: "org-a",
      resume: { stepId: "wait-for-payment", outcome: "timedOut" },
      store,
      log: () => {},
    });

    expect(plan?.ctx.stepResults["wait-for-payment"]).toMatchObject({
      status: "timedOut",
    });
    expect(plan?.queue.map((s) => s.id)).toEqual(["after", "side"]);
  });

  it("does not resume a run that is no longer waiting", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { runs, store } = memoryResumeStore(cache);
    runs.set("run-1", { status: "cancelled", workflowId: "wf-1" });

    const plan = await prepareCollectResume({
      runId: "run-1",
      organizationId: "org-a",
      resume: completed,
      store,
      log: () => {},
    });

    expect(plan).toBeNull();
    expect(runs.get("run-1")?.status).toBe("cancelled");
  });

  it("refuses a resume from another organization", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { store } = memoryResumeStore(cache);

    await expect(
      prepareCollectResume({
        runId: "run-1",
        organizationId: "org-b",
        resume: completed,
        store,
        log: () => {},
      }),
    ).rejects.toThrow("organization");
  });
});

describe("resume dispatch", () => {
  it("names the run and step and needs no definition", () => {
    const payload = collectResumePayload({
      runId: "run-1",
      organizationId: "org-a",
      stepId: "wait-for-payment",
      outcome: "completed",
      collectedEvents,
    });

    expect(payload).toMatchObject({
      runId: "run-1",
      organizationId: "org-a",
      resume: { stepId: "wait-for-payment", outcome: "completed" },
    });
    // Resume markers never travel in trigger data, which callers control
    expect(payload.triggerData).toEqual({});
  });

  it("resumes timed out collects once their deadline passes", async () => {
    const due: CollectDeadline = {
      workflowRunId: "run-1",
      organizationId: "org-a",
      stepId: "wait-for-payment",
      correlationValue: "o-1",
    };
    const removed: string[] = [];
    const dispatched: unknown[] = [];

    await sweepCollectTimeouts({
      claimDue: async () => [due],
      removePending: async (d) => {
        removed.push(d.workflowRunId);
      },
      dispatch: async (payload) => {
        dispatched.push(payload);
      },
      reschedule: async () => {},
    });

    expect(removed).toEqual(["run-1"]);
    expect(dispatched).toEqual([
      collectResumePayload({
        runId: "run-1",
        organizationId: "org-a",
        stepId: "wait-for-payment",
        outcome: "timedOut",
      }),
    ]);
  });
});

const CACHE_URL = process.env.CACHE_URL;

const valkey = await (async () => {
  if (!CACHE_URL) return null;
  const client = new Redis(CACHE_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  try {
    await client.connect();
    await client.ping();
    return client;
  } catch {
    client.disconnect();
    return null;
  }
})();

afterAll(() => valkey?.disconnect());

describe.skipIf(!valkey)("collect resume state in Valkey", () => {
  it("hands a checkpoint to one resume only", async () => {
    const runId = `run-${crypto.randomUUID()}`;
    const checkpoint = checkpointFor(
      {
        status: "waiting",
        stepId: "wait-for-payment",
        waitFor: { organizationId: "org-a" } as never,
        queue: [],
        visited: ["trigger", "wait-for-payment"],
      },
      newContext(),
    );

    await saveCheckpoint(runId, checkpoint, Date.now() + 60_000, valkey);

    const takes = await Promise.all([
      takeCheckpoint(runId, "wait-for-payment", valkey),
      takeCheckpoint(runId, "wait-for-payment", valkey),
    ]);

    expect(takes.filter(Boolean)).toEqual([checkpoint]);
  });

  it("claims a passed deadline once and leaves future ones", async () => {
    const entry = (workflowRunId: string): CollectDeadline => ({
      workflowRunId,
      organizationId: "org-a",
      stepId: "wait-for-payment",
      correlationValue: "o-1",
    });
    const due = entry(`run-${crypto.randomUUID()}`);
    const later = entry(`run-${crypto.randomUUID()}`);
    const now = Date.now();

    await scheduleCollectTimeout(due, now - 1, valkey);
    await scheduleCollectTimeout(later, now + 60_000, valkey);

    const [first, second] = await Promise.all([
      claimDueCollectTimeouts(now, 100, valkey),
      claimDueCollectTimeouts(now, 100, valkey),
    ]);
    const ids = [...first, ...second].map((d) => d.workflowRunId);

    expect(ids.filter((id) => id === due.workflowRunId)).toHaveLength(1);
    expect(ids).not.toContain(later.workflowRunId);

    await valkey?.zrem("vortex:collect-index:deadlines", JSON.stringify(later));
  });
});
