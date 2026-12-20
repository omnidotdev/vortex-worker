/**
 * A collect step parks its run: no later step runs until the expected events
 * arrive or the collect times out. The resume reloads the workflow's stored
 * definition (the resume dispatch carries none) and continues from the step
 * after the collect, exactly once however many resumes are dispatched
 */

import { afterAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import Redis from "iovalkey";

import { ValidationError } from "lib/errors";
import { computeUsageKey, stretchStartedAt } from "../db/runLogger";
import {
  claimDueCollectTimeouts,
  removeCollectTimeout,
  scheduleCollectRetry,
  scheduleCollectTimeout,
} from "../dsl/collect-state";
import { createExecutionContext, executeStep } from "../dsl/executor";
import { saveCheckpoint, takeCheckpoint } from "../dsl/run-checkpoint";
import { WorkflowDefinition as WorkflowDefinitionSchema } from "../dsl/types";
import { dispatchCollectOutcomes } from "../events/collect-dispatch";
import { collectResumePayload } from "../events/collect-resume";
import { sweepCollectTimeouts } from "../events/collect-timeout-sweeper";
import {
  ClaimedResumeError,
  checkpointFor,
  prepareCollectResume,
  runSteps,
  settleFailedResume,
} from "../workflows/dslRun";

import type { CollectDeadline } from "../dsl/collect-state";
import type { CheckpointCache } from "../dsl/run-checkpoint";
import type { CollectStep, Step, WorkflowDefinition } from "../dsl/types";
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

type MemoryRun = {
  status: string;
  workflowId: string;
  organizationId: string;
  waitingStepId: string | null;
};

/**
 * A resume store over an in-memory run table and checkpoint cache. Its claim
 * behaves like the real one: only a run waiting on the step, in the resume's
 * organization, is claimed
 */
const memoryResumeStore = (
  cache: CheckpointCache,
  { isActive = true }: { isActive?: boolean } = {},
) => {
  const runs = new Map<string, MemoryRun>([
    [
      "run-1",
      {
        status: "waiting",
        workflowId: "wf-1",
        organizationId: "org-a",
        waitingStepId: "wait-for-payment",
      },
    ],
  ]);
  const store: ResumeStore = {
    takeCheckpoint: (runId, stepId) => takeCheckpoint(runId, stepId, cache),
    claimWaitingRun: async (runId, { stepId, organizationId }) => {
      const run = runs.get(runId);
      if (
        run?.status !== "waiting" ||
        run.waitingStepId !== stepId ||
        run.organizationId !== organizationId
      )
        return null;
      run.status = "running";
      run.waitingStepId = null;
      return { workflowId: run.workflowId };
    },
    loadWorkflow: async (workflowId) =>
      workflowId === "wf-1"
        ? {
            organizationId: "org-a",
            isActive,
            definition: structuredClone(definition),
          }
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
    // Breadth-first, as without the pause: `side` was queued before `after`
    expect(started).toEqual(["side", "after"]);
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
    expect(plan?.queue.map((s) => s.id)).toEqual(["side", "after"]);
  });

  it("does not resume a run that is no longer waiting", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { runs, store } = memoryResumeStore(cache);
    runs.set("run-1", {
      status: "cancelled",
      workflowId: "wf-1",
      organizationId: "org-a",
      waitingStepId: null,
    });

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

  it("ignores a resume from another organization without taking any state", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { runs, store } = memoryResumeStore(cache);

    const ignored = await prepareCollectResume({
      runId: "run-1",
      organizationId: "org-b",
      resume: { stepId: "wait-for-payment", outcome: "timedOut" },
      store,
      log: () => {},
    });

    expect(ignored).toBeNull();
    expect(runs.get("run-1")?.status).toBe("waiting");
    expect(cache.store.size).toBe(1);

    // The rightful completion still resumes the run
    const plan = await prepareCollectResume({
      runId: "run-1",
      organizationId: "org-a",
      resume: completed,
      store,
      log: () => {},
    });
    expect(plan).not.toBeNull();
    expect(runs.get("run-1")?.status).toBe("running");
  });

  it("ignores a late resume for an earlier collect while the run waits on another", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { runs, store } = memoryResumeStore(cache);

    const plan = await prepareCollectResume({
      runId: "run-1",
      organizationId: "org-a",
      resume: { stepId: "an-earlier-collect", outcome: "timedOut" },
      store,
      log: () => {},
    });

    expect(plan).toBeNull();
    expect(runs.get("run-1")?.status).toBe("waiting");
  });

  it("keeps the saved state when the claim hits a database error, so a retry continues the run", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { runs, store } = memoryResumeStore(cache);

    let blips = 1;
    const flaky: ResumeStore = {
      ...store,
      claimWaitingRun: async (runId, wait) => {
        if (blips-- > 0) throw new Error("connection terminated unexpectedly");
        return store.claimWaitingRun(runId, wait);
      },
    };
    const resume = () =>
      prepareCollectResume({
        runId: "run-1",
        organizationId: "org-a",
        resume: completed,
        store: flaky,
        log: () => {},
      });

    const first = resume();
    await expect(first).rejects.toThrow("connection terminated");
    // The run was never claimed, so nothing marks it failed
    await expect(first).rejects.not.toBeInstanceOf(ClaimedResumeError);
    expect(runs.get("run-1")?.status).toBe("waiting");

    const retry = await resume();
    expect(retry?.ctx.stepResults["wait-for-payment"]).toMatchObject({
      status: "completed",
      collectedEvents,
    });
    expect(runs.get("run-1")?.status).toBe("running");
  });

  it("fails a claimed run whose saved state is gone", async () => {
    const cache = memoryCache();
    const { runs, store } = memoryResumeStore(cache);

    const run = prepareCollectResume({
      runId: "run-1",
      organizationId: "org-a",
      resume: completed,
      store,
      log: () => {},
    });

    await expect(run).rejects.toBeInstanceOf(ClaimedResumeError);
    await expect(run).rejects.toThrow("gone");
    expect(runs.get("run-1")?.status).toBe("running");
  });

  it("fails a claimed run whose workflow was turned off while it waited", async () => {
    const cache = memoryCache();
    await runUntilParked(cache);
    const { store } = memoryResumeStore(cache, { isActive: false });

    const run = prepareCollectResume({
      runId: "run-1",
      organizationId: "org-a",
      resume: completed,
      store,
      log: () => {},
    });

    await expect(run).rejects.toBeInstanceOf(ClaimedResumeError);
    await expect(run).rejects.toThrow("turned off");
  });
});

describe("settling a failed resume", () => {
  const resume = {
    stepId: "wait-for-payment",
    outcome: "completed" as const,
    collectedEvents,
  };

  const settle = async (error: unknown, scheduleFails = false) => {
    const failed: unknown[] = [];
    const retried: unknown[] = [];
    await settleFailedResume(
      error,
      { runId: "run-1", organizationId: "org-a", resume },
      {
        failRun: async (claimed) => {
          failed.push(claimed);
        },
        scheduleRetry: async (retry) => {
          if (scheduleFails) throw new Error("cache down");
          retried.push(retry);
        },
        log: () => {},
      },
    );
    return { failed, retried };
  };

  it("fails a run the resume claimed", async () => {
    const claimed = new ClaimedResumeError(new Error("workflow gone"));
    const { failed, retried } = await settle(claimed);

    expect(failed).toEqual([claimed]);
    expect(retried).toEqual([]);
  });

  it("sends a resume that never claimed the run again, events included", async () => {
    const { failed, retried } = await settle(new Error("connection reset"));

    expect(failed).toEqual([]);
    expect(retried).toEqual([
      {
        workflowRunId: "run-1",
        organizationId: "org-a",
        stepId: "wait-for-payment",
        outcome: "completed",
        collectedEvents,
      },
    ]);
  });

  it("does not throw when the retry cannot be scheduled", async () => {
    await expect(settle(new Error("connection reset"), true)).resolves.toEqual({
      failed: [],
      retried: [],
    });
  });
});

describe("collect timeouts", () => {
  const withTimeout = (timeout: string) =>
    ({
      ...collectStep,
      collect: { ...(collectStep as CollectStep).collect, timeout },
    }) as Step;

  it("reads ms, s, m, h, and a bare number of milliseconds", async () => {
    for (const [timeout, ms] of [
      ["500ms", 500],
      ["30s", 30_000],
      ["5m", 300_000],
      ["2h", 7_200_000],
      ["250", 250],
    ] as const) {
      const before = Date.now();
      const { waitFor } = await executeStep(
        definition,
        withTimeout(timeout),
        newContext(),
      );
      expect(waitFor?.timeout).toBeGreaterThanOrEqual(before + ms);
      expect(waitFor?.timeout).toBeLessThanOrEqual(Date.now() + ms);
    }
  });

  it("refuses an unknown unit instead of waiting 1 second", async () => {
    const run = executeStep(definition, withTimeout("1d"), newContext());

    await expect(run).rejects.toBeInstanceOf(ValidationError);
    await expect(run).rejects.toThrow("ms, s, m, or h");
  });

  it("refuses an unknown unit when the definition is validated", () => {
    const parse = (timeout: string) =>
      WorkflowDefinitionSchema.safeParse({
        version: "1.0",
        steps: [{ ...withTimeout(timeout) }],
        edges: [],
      }).success;

    expect(parse("5m")).toBe(true);
    expect(parse("1d")).toBe(false);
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

  it("sends a retried completion with its events and drops no pending collect", async () => {
    const removed: string[] = [];
    const dispatched: unknown[] = [];

    await sweepCollectTimeouts({
      claimDue: async () => [
        {
          workflowRunId: "run-1",
          organizationId: "org-a",
          stepId: "wait-for-payment",
          outcome: "completed",
          collectedEvents,
        },
      ],
      removePending: async (d) => {
        removed.push(d.workflowRunId);
      },
      dispatch: async (payload) => {
        dispatched.push(payload);
      },
      reschedule: async () => {},
    });

    expect(removed).toEqual([]);
    expect(dispatched).toEqual([
      collectResumePayload({
        runId: "run-1",
        organizationId: "org-a",
        stepId: "wait-for-payment",
        outcome: "completed",
        collectedEvents,
      }),
    ]);
  });

  it("puts a resume whose dispatch fails back on the sweep list", async () => {
    const rescheduled: CollectDeadline[] = [];
    const entry: CollectDeadline = {
      workflowRunId: "run-1",
      organizationId: "org-a",
      stepId: "wait-for-payment",
      outcome: "completed",
      collectedEvents,
    };

    await sweepCollectTimeouts({
      claimDue: async () => [entry],
      removePending: async () => {},
      dispatch: async () => {
        throw new Error("engine unavailable");
      },
      reschedule: async (d) => {
        rescheduled.push(d);
      },
    });

    expect(rescheduled).toEqual([entry]);
  });
});

describe("sending collect outcomes from the router", () => {
  const completedCollect = {
    workflowRunId: "run-1",
    stepId: "wait-for-payment",
    correlationValue: "o-1",
    receivedEvents: collectedEvents as never,
  };

  const recordingDeps = (failPushFor: string[] = []) => {
    const pushed: unknown[] = [];
    const retried: unknown[] = [];
    const removed: unknown[] = [];
    return {
      pushed,
      retried,
      removed,
      deps: {
        push: async (payload: ReturnType<typeof collectResumePayload>) => {
          if (failPushFor.includes(payload.runId)) {
            throw new Error("engine unavailable");
          }
          pushed.push(payload);
        },
        scheduleRetry: (async (retry: unknown) => {
          retried.push(retry);
        }) as typeof scheduleCollectRetry,
        removeTimeout: (async (entry: unknown) => {
          removed.push(entry);
        }) as typeof removeCollectTimeout,
      },
    };
  };

  it("sends a completion and drops its deadline from the sweep list", async () => {
    const { deps, pushed, removed, retried } = recordingDeps();

    await dispatchCollectOutcomes(
      { organizationId: "org-a", completed: [completedCollect], timedOut: [] },
      deps,
    );

    expect(pushed).toEqual([
      collectResumePayload({
        runId: "run-1",
        organizationId: "org-a",
        stepId: "wait-for-payment",
        outcome: "completed",
        collectedEvents,
      }),
    ]);
    expect(removed).toEqual([
      {
        workflowRunId: "run-1",
        organizationId: "org-a",
        stepId: "wait-for-payment",
        correlationValue: "o-1",
      },
    ]);
    expect(retried).toEqual([]);
  });

  it("keeps the collected events when the completion send fails", async () => {
    const { deps, retried, removed } = recordingDeps(["run-1"]);

    await dispatchCollectOutcomes(
      { organizationId: "org-a", completed: [completedCollect], timedOut: [] },
      deps,
    );

    expect(retried).toEqual([
      {
        workflowRunId: "run-1",
        organizationId: "org-a",
        stepId: "wait-for-payment",
        outcome: "completed",
        collectedEvents,
      },
    ]);
    // The timeout must not win over the retried completion
    expect(removed).toHaveLength(1);
  });

  it("sends the other resumes when one send fails", async () => {
    const { deps, pushed } = recordingDeps(["run-1"]);

    await dispatchCollectOutcomes(
      {
        organizationId: "org-a",
        completed: [
          completedCollect,
          { ...completedCollect, workflowRunId: "run-2" },
        ],
        timedOut: [
          {
            workflowRunId: "run-3",
            stepId: "wait-for-payment",
            correlationValue: "o-3",
          },
        ],
      },
      deps,
    );

    expect(pushed.map((p) => (p as { runId: string }).runId)).toEqual([
      "run-2",
      "run-3",
    ]);
  });
});

describe("compute billing", () => {
  it("keys each stretch of a run by when it started", () => {
    const startedAt = new Date("2026-12-20T12:00:00Z");

    expect(computeUsageKey("run-1", startedAt)).toBe(
      `compute-run-1-${startedAt.getTime()}`,
    );
    expect(
      computeUsageKey("run-1", new Date(startedAt.getTime() + 1)),
    ).not.toBe(computeUsageKey("run-1", startedAt));
  });

  it("times a resumed stretch from when its wait ended", () => {
    const startedAt = new Date("2026-12-20T12:00:00Z");
    const resumedAt = new Date("2026-12-20T14:00:00Z");

    // Never parked, or parked and still waiting: the stretch it parked from
    expect(
      stretchStartedAt({ startedAt, waitingStepId: null, waitingUntil: null }),
    ).toBe(startedAt);
    expect(
      stretchStartedAt({
        startedAt,
        waitingStepId: "wait-for-payment",
        waitingUntil: new Date("2026-12-20T12:05:00Z"),
      }),
    ).toBe(startedAt);

    // Resumed: the wait ended at the resume
    expect(
      stretchStartedAt({
        startedAt,
        waitingStepId: null,
        waitingUntil: resumedAt,
      }),
    ).toBe(resumedAt);
  });

  const runLoggerSource = readFileSync(
    join(import.meta.dirname, "../db/runLogger.ts"),
    "utf-8",
  );
  const functionBody = (fn: string) =>
    runLoggerSource
      .split(`export async function ${fn}(`)[1]
      ?.split("\nexport ")[0];

  it("bills parking, completing, and failing a stretch under the same key", () => {
    for (const fn of ["markRunWaiting", "markRunComplete", "markRunFailed"]) {
      expect(functionBody(fn)).toContain(
        "recordStretchCompute(runId, run, organizationId)",
      );
    }
    expect(runLoggerSource).toContain("computeUsageKey(runId, stretchStart)");
    expect(runLoggerSource).not.toContain("`compute-${runId}`");
  });

  it("keeps a resumed run's first start", () => {
    const claim = functionBody("claimWaitingRun");
    expect(claim).not.toContain("startedAt:");
    expect(claim).toContain("waitingUntil: new Date()");
  });
});

describe("a finished run keeps a cancel that landed first", () => {
  const runLoggerSource = readFileSync(
    join(import.meta.dirname, "../db/runLogger.ts"),
    "utf-8",
  );

  it("completes or fails only a running or waiting run", () => {
    expect(runLoggerSource).toContain(
      'const ACTIVE_RUN_STATUSES: RunStatus[] = ["running", "waiting"];',
    );
    for (const fn of ["markRunComplete", "markRunFailed"]) {
      const body = runLoggerSource
        .split(`export async function ${fn}(`)[1]
        ?.split("\nexport ")[0];
      expect(body).toContain("updateRunFrom(runId, ACTIVE_RUN_STATUSES,");
    }
  });

  it("closes the collect step's log when a claimed resume fails", () => {
    const workflowSource = readFileSync(
      join(import.meta.dirname, "../workflows/dsl.workflow.ts"),
      "utf-8",
    );
    const failRun = workflowSource.split("failRun: async (claimed) => {")[1];
    expect(failRun?.split("},")[0]).toContain("closeCollectStep(");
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

  it("drops a completed collect's deadline and keeps a retried completion's events", async () => {
    const entry: CollectDeadline = {
      workflowRunId: `run-${crypto.randomUUID()}`,
      organizationId: "org-a",
      stepId: "wait-for-payment",
      correlationValue: "o-1",
    };
    const retryRunId = `run-${crypto.randomUUID()}`;
    const now = Date.now();

    await scheduleCollectTimeout(entry, now - 1, valkey);
    await removeCollectTimeout({ ...entry, correlationValue: "o-1" }, valkey);
    await scheduleCollectRetry(
      {
        workflowRunId: retryRunId,
        organizationId: "org-a",
        stepId: "wait-for-payment",
        outcome: "completed",
        collectedEvents,
      },
      now - 1,
      valkey,
    );

    const due = (await claimDueCollectTimeouts(now, 1000, valkey)).filter(
      (d) =>
        d.workflowRunId === entry.workflowRunId ||
        d.workflowRunId === retryRunId,
    );

    expect(due).toEqual([
      {
        workflowRunId: retryRunId,
        organizationId: "org-a",
        stepId: "wait-for-payment",
        outcome: "completed",
        collectedEvents,
      },
    ]);
  });
});
