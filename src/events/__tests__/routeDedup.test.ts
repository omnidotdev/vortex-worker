import { describe, expect, it } from "bun:test";

import { workflowRunTable } from "db/schema";

import routeEvent from "../router";
import { makeFakeRedis } from "./fakeRedis";

import type { EventSubscription } from "db/schema";
import type { RouterDeps } from "../router";
import type { OmniEvent } from "../types";

/**
 * routeEvent's dedup lifecycle against a fake database and a fake Redis: the
 * event is only remembered as processed once its subscription deliveries and
 * workflow runs are recorded, any failure leaves it retryable, and a retry
 * does not redo work that already ran
 */

let orgCounter = 0;

/** Each test uses its own org so the subscription cache never carries over */
const makeEvent = (
  organizationId: string,
  overrides: Partial<OmniEvent> = {},
): OmniEvent => ({
  id: "evt-1",
  type: "aether.billing.suspended",
  source: "omni.aether",
  data: { workspaceId: "w1" },
  timestamp: "2026-11-29T00:00:00Z",
  organizationId,
  ...overrides,
});

const SUBSCRIPTION = {
  id: "sub-1",
  typePattern: "aether.billing.*",
  sourcePattern: null,
} as unknown as EventSubscription;

const WORKFLOW = {
  id: "wf-1",
  organizationId: "org",
  isActive: true,
  definition: { steps: [] },
};

const RULE = {
  id: "rule-1",
  workflowId: WORKFLOW.id,
  typePattern: "aether.billing.*",
  sourcePattern: null,
  celCondition: null,
  condition: null,
  transform: null,
  batch: null,
};

type Run = { id: string; engineWorkflowId: string; status: string };

/** Values bound in a drizzle condition, e.g. `eq(col, "x")` binds "x" */
const boundValues = (where: unknown): unknown[] => {
  const chunks = (where as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks.flatMap((chunk) => {
    if (chunk && typeof chunk === "object") {
      if ("queryChunks" in chunk) return boundValues(chunk);
      if (chunk.constructor?.name === "Param" && "value" in chunk) {
        return [(chunk as { value: unknown }).value];
      }
    }
    return [];
  });
};

const makeHarness = ({ rules = [] as (typeof RULE)[] } = {}) => {
  const organizationId = `org-${++orgCounter}`;
  const redis = makeFakeRedis();
  const recorded: { eventId: string; subscriptionIds: string[] }[] = [];
  const runs: Run[] = [];
  const pushes: { name: string; payload: Record<string, unknown> }[] = [];
  let admitted = 0;
  let lookup: () => Promise<EventSubscription[]> = async () => [SUBSCRIPTION];
  let record: () => Promise<void> = async () => {};
  let findWorkflow: (id: string) => Promise<typeof WORKFLOW> = async (id) => ({
    ...WORKFLOW,
    id,
    organizationId,
  });

  const db = {
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) =>
        Object.assign(Promise.resolve(), {
          returning: async () => {
            if (table !== workflowRunTable) return [];
            const row = {
              id: `run-${runs.length + 1}`,
              engineWorkflowId: String(values.engineWorkflowId),
              status: String(values.status),
            };
            runs.push(row);
            return [row];
          },
        }),
    }),
    update: () => ({
      set: (patch: Partial<Run>) => ({
        where: async (where: unknown) => {
          const ids = boundValues(where);
          for (const run of runs)
            if (ids.includes(run.id)) Object.assign(run, patch);
        },
      }),
    }),
    query: {
      eventRoutingRuleTable: {
        findMany: async () => rules,
      },
      workflowTable: {
        findFirst: async ({ where }: { where: unknown }) =>
          findWorkflow(String(boundValues(where)[0])),
      },
      workflowRunTable: {
        findFirst: async ({ where }: { where: unknown }) => {
          const values = boundValues(where);
          return runs.find((run) => values.includes(run.engineWorkflowId));
        },
      },
    },
    select: () => ({ from: () => ({ where: () => lookup() }) }),
  } as unknown as RouterDeps["db"];

  const hatchet = {
    event: {
      push: async (name: string, payload: Record<string, unknown>) => {
        pushes.push({ name, payload });
      },
    },
  } as unknown as RouterDeps["hatchet"];

  const deps: RouterDeps = {
    db,
    hatchet,
    cache: redis.cache,
    queueDeliveries: async (event, subscriptions) => {
      await record();
      recorded.push({
        eventId: event.id,
        subscriptionIds: subscriptions.map((sub) => sub.id),
      });
      return { attempts: Promise.resolve() };
    },
    admitRuns: async () => {
      admitted += 1;
      return true;
    },
    routeTimeoutMs: 1_000,
  };

  return {
    organizationId,
    event: makeEvent(organizationId),
    deps,
    redis,
    recorded,
    runs,
    pushes,
    admitted: () => admitted,
    doneWrites: () => redis.setCalls.filter((call) => call.value === "done"),
    setLookup: (fn: typeof lookup) => {
      lookup = fn;
    },
    setRecord: (fn: typeof record) => {
      record = fn;
    },
    setFindWorkflow: (fn: typeof findWorkflow) => {
      findWorkflow = fn;
    },
  };
};

/** A promise the test settles by hand */
const deferred = () => {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("routeEvent dedup", () => {
  it("sets the done key once, after the delivery is recorded", async () => {
    const h = makeHarness();
    h.setRecord(async () => {
      // Still only claimed while the delivery is being recorded
      expect(h.doneWrites()).toHaveLength(0);
    });

    await routeEvent(h.event, h.deps);

    expect(h.recorded).toEqual([
      { eventId: "evt-1", subscriptionIds: ["sub-1"] },
    ]);
    expect(h.doneWrites()).toHaveLength(1);

    // A redelivery is now a duplicate
    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(1);
    expect(h.doneWrites()).toHaveLength(1);
  });

  it("a failed subscription lookup surfaces, leaves no done key, and the retry is processed", async () => {
    const h = makeHarness();
    h.setLookup(async () => {
      throw new Error("connection terminated");
    });

    await expect(routeEvent(h.event, h.deps)).rejects.toThrow(
      "connection terminated",
    );
    expect(h.redis.keys()).toEqual([]);
    expect(h.recorded).toHaveLength(0);

    h.setLookup(async () => [SUBSCRIPTION]);
    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(1);
    expect(h.doneWrites()).toHaveLength(1);
  });

  it("a failed delivery recording surfaces and leaves the event retryable", async () => {
    const h = makeHarness();
    h.setRecord(async () => {
      throw new Error("Failed to record 1 of 1 subscription deliveries");
    });

    await expect(routeEvent(h.event, h.deps)).rejects.toThrow(
      "Failed to record",
    );
    expect(h.redis.keys()).toEqual([]);

    h.setRecord(async () => {});
    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(1);
  });

  it("skips a concurrent duplicate (the other replica) while the first is in flight", async () => {
    const h = makeHarness();
    const gate = deferred();
    h.setRecord(() => gate.promise);

    const first = routeEvent(h.event, h.deps);
    // Let the first route claim the event and reach the recording step
    await Bun.sleep(0);
    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(0);

    gate.resolve();
    await first;
    expect(h.recorded).toHaveLength(1);
    expect(h.doneWrites()).toHaveLength(1);
  });

  it("a timeout keeps the claim while the run is live, and a late success marks it done", async () => {
    const h = makeHarness();
    h.deps.routeTimeoutMs = 10;
    const hung = deferred();
    h.setRecord(() => hung.promise);

    await expect(routeEvent(h.event, h.deps)).rejects.toThrow(
      "timed out after 10ms",
    );

    // The other replica (or a retry) cannot route it while the run is live
    h.setRecord(async () => {});
    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(0);

    hung.resolve();
    await Bun.sleep(0);
    expect(h.recorded).toHaveLength(1);
    expect(h.doneWrites()).toHaveLength(1);

    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(1);
  });

  it("a timeout followed by a late failure releases the claim so a retry is processed", async () => {
    const h = makeHarness();
    h.deps.routeTimeoutMs = 10;
    const hung = deferred();
    h.setRecord(() => hung.promise);

    await expect(routeEvent(h.event, h.deps)).rejects.toThrow(
      "timed out after 10ms",
    );
    expect(h.redis.keys()).toHaveLength(1);

    hung.reject(new Error("db down"));
    await Bun.sleep(0);
    expect(h.redis.keys()).toEqual([]);
    expect(h.doneWrites()).toHaveLength(0);

    h.setRecord(async () => {});
    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(1);
    expect(h.doneWrites()).toHaveLength(1);
  });

  it("an event with no matching subscription or rule is still marked done", async () => {
    const h = makeHarness();
    h.setLookup(async () => []);

    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(0);
    expect(h.doneWrites()).toHaveLength(1);
  });
});

describe("routeEvent workflow dispatch", () => {
  const executes = (h: ReturnType<typeof makeHarness>) =>
    h.pushes.filter((p) => p.name === "workflow:execute");

  it("starts one run and marks the event done", async () => {
    const h = makeHarness({ rules: [RULE] });

    await routeEvent(h.event, h.deps);

    expect(h.runs).toEqual([
      {
        id: "run-1",
        engineWorkflowId: `event-${WORKFLOW.id}-${RULE.id}-evt-1`,
        status: "running",
      },
    ]);
    expect(executes(h)).toHaveLength(1);
    expect(h.admitted()).toBe(1);
    expect(h.doneWrites()).toHaveLength(1);
  });

  it("a retry after a partial failure only runs what did not run", async () => {
    const second = { ...RULE, id: "rule-2", workflowId: "wf-2" };
    const h = makeHarness({ rules: [RULE, second] });
    // The first rule's run starts, then the second rule's lookup fails
    h.setFindWorkflow(async (id) => {
      if (id === "wf-2") throw new Error("connection terminated");
      return { ...WORKFLOW, id, organizationId: h.organizationId };
    });

    await expect(routeEvent(h.event, h.deps)).rejects.toThrow(
      "connection terminated",
    );
    expect(h.runs).toHaveLength(1);
    expect(h.recorded).toHaveLength(1);

    h.setFindWorkflow(async (id) => ({
      ...WORKFLOW,
      id,
      organizationId: h.organizationId,
    }));
    await routeEvent(h.event, h.deps);

    expect(h.runs.map((run) => run.engineWorkflowId)).toEqual([
      `event-wf-1-rule-1-evt-1`,
      `event-wf-2-rule-2-evt-1`,
    ]);
    expect(executes(h)).toHaveLength(2);
    expect(h.admitted()).toBe(2);
    expect(h.doneWrites()).toHaveLength(1);
  });

  it("re-pushes a run whose dispatch never landed, without admitting it twice", async () => {
    const h = makeHarness({ rules: [RULE] });
    // A run row written by an earlier attempt whose dispatch never landed
    h.runs.push({
      id: "run-1",
      engineWorkflowId: `event-${WORKFLOW.id}-${RULE.id}-evt-1`,
      status: "pending",
    });

    await routeEvent(h.event, h.deps);

    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]?.status).toBe("running");
    expect(executes(h)).toHaveLength(1);
    expect(h.admitted()).toBe(0);
  });
});

describe("routeEvent tier sync", () => {
  it("bridges a platform plan event once, even when both replicas see it", async () => {
    const h = makeHarness();
    h.setLookup(async () => []);
    const event = makeEvent(h.organizationId, {
      type: "platform.plan.updated",
      source: "omni.platform",
      data: { planId: "plan-1" },
    });

    await Promise.all([routeEvent(event, h.deps), routeEvent(event, h.deps)]);

    expect(h.pushes.filter((p) => p.name === "tier:sync")).toHaveLength(1);
  });
});

describe("routeEvent subscription conditions", () => {
  const scoped = (id: string, workspaceId: string) =>
    ({
      ...SUBSCRIPTION,
      id,
      condition: `event.data.workspaceId == "${workspaceId}"`,
    }) as unknown as EventSubscription;

  it("delivers only to subscriptions whose condition the event satisfies", async () => {
    const h = makeHarness();
    h.setLookup(async () => [
      SUBSCRIPTION,
      scoped("sub-w1", "w1"),
      scoped("sub-w2", "w2"),
    ]);

    await routeEvent(h.event, h.deps);

    expect(h.recorded).toEqual([
      { eventId: "evt-1", subscriptionIds: ["sub-1", "sub-w1"] },
    ]);
  });

  it("a condition that does not parse matches nothing", async () => {
    const h = makeHarness();
    h.setLookup(async () => [
      {
        ...SUBSCRIPTION,
        id: "sub-bad",
        condition: 'event.data.workspaceId == "',
      } as unknown as EventSubscription,
    ]);

    await routeEvent(h.event, h.deps);

    expect(h.recorded).toHaveLength(0);
  });
});
