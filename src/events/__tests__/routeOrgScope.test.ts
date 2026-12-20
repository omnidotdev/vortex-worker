import { describe, expect, it } from "bun:test";

import { workflowRunTable } from "db/schema";

import routeEvent from "../router";

import type { RouterDeps } from "../router";
import type { OmniEvent } from "../types";

/**
 * An event is routed only within its own organization: a routing rule that
 * points at another organization's workflow never dispatches it (also after
 * batching), and only the event organization's schemas validate or migrate
 * its data, never another organization's schema of the same name.
 *
 * The fake database answers a query like SQL would: a row matches when every
 * value bound in the condition is one of the row's values
 */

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

const matches = (row: Record<string, unknown>, where: unknown) => {
  const values = Object.values(row);
  return boundValues(where).every((value) => values.includes(value));
};

let counter = 0;

type Row = Record<string, unknown>;

const makeHarness = ({
  workflows,
  schemas = [],
  rule = {},
}: {
  /** Workflow rows, given the event's organization */
  workflows: (organizationId: string) => Row[];
  schemas?: Row[];
  rule?: Row;
}) => {
  const n = ++counter;
  const organizationId = `org-a-${n}`;
  const workflowRows = workflows(organizationId);
  const runs: Row[] = [];
  const pushes: { name: string; payload: Record<string, unknown> }[] = [];

  const rules = [
    {
      id: `rule-${n}`,
      organizationId,
      workflowId: "wf-target",
      typePattern: "order.*",
      sourcePattern: null,
      celCondition: null,
      condition: null,
      transform: null,
      batch: null,
      ...rule,
    },
  ];

  const db = {
    insert: (table: unknown) => ({
      values: (values: Row) =>
        Object.assign(Promise.resolve(), {
          returning: async () => {
            if (table !== workflowRunTable) return [];
            const row = { id: `run-${runs.length + 1}`, ...values };
            runs.push(row);
            return [row];
          },
        }),
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
    query: {
      eventRoutingRuleTable: { findMany: async () => rules },
      workflowTable: {
        findFirst: async ({ where }: { where: unknown }) =>
          workflowRows.find((row) => matches(row, where)),
      },
      workflowRunTable: { findFirst: async () => undefined },
      eventSchemaTable: {
        findMany: async ({ where }: { where: unknown }) =>
          schemas.filter((row) => matches(row, where)),
      },
    },
    select: () => ({ from: () => ({ where: async () => [] }) }),
  } as unknown as RouterDeps["db"];

  const deps: RouterDeps = {
    db,
    hatchet: {
      event: {
        push: async (name: string, payload: Record<string, unknown>) => {
          pushes.push({ name, payload });
        },
      },
    } as unknown as RouterDeps["hatchet"],
    cache: null,
    queueDeliveries: async () => ({ attempts: Promise.resolve() }),
    admitRuns: async () => true,
    routeTimeoutMs: 1_000,
  };

  const event = (overrides: Partial<OmniEvent> = {}): OmniEvent => ({
    id: `evt-${n}`,
    type: "order.created",
    source: "shop",
    data: { orderId: "o-1" },
    timestamp: "2026-12-19T00:00:00Z",
    organizationId,
    ...overrides,
  });

  const executes = () => pushes.filter((p) => p.name === "workflow:execute");

  return { organizationId, deps, event, runs, executes };
};

const workflow = (organizationId: string): Row => ({
  id: "wf-target",
  organizationId,
  isActive: true,
  definition: { steps: [] },
});

describe("routeEvent organization scope", () => {
  it("dispatches a rule's workflow in the event's organization", async () => {
    const h = makeHarness({ workflows: (org) => [workflow(org)] });

    await routeEvent(h.event(), h.deps);

    expect(h.executes()).toHaveLength(1);
    expect(h.runs).toHaveLength(1);
  });

  it("never dispatches a rule that points at another organization's workflow", async () => {
    const h = makeHarness({ workflows: () => [workflow("org-b")] });

    await routeEvent(h.event(), h.deps);

    expect(h.executes()).toHaveLength(0);
    // No run row carrying this event's data is written for the other org
    expect(h.runs).toHaveLength(0);
  });

  it("never flushes a batch into another organization's workflow", async () => {
    const h = makeHarness({
      workflows: () => [workflow("org-b")],
      rule: { batch: { maxSize: 1, maxWaitMs: 60_000 } },
    });

    await routeEvent(h.event(), h.deps);
    await Bun.sleep(0);

    expect(h.executes()).toHaveLength(0);
    expect(h.runs).toHaveLength(0);
  });

  it("ignores another organization's schema of the same name", async () => {
    const strictSchema = (organizationId: string): Row => ({
      id: `schema-${organizationId}`,
      name: "order.created",
      version: 1,
      organizationId,
      enforcement: "strict",
      payloadSchema: {
        type: "object",
        required: ["mustExist"],
        properties: { mustExist: { type: "string" } },
      },
    });
    const h = makeHarness({
      workflows: (org) => [workflow(org)],
      schemas: [strictSchema("org-b")],
    });

    await routeEvent(h.event({ schemaId: "order.created" }), h.deps);

    // org-b's strict schema would have rejected this event
    expect(h.executes()).toHaveLength(1);
  });

  it("still validates against the event organization's own schema", async () => {
    const h = makeHarness({ workflows: (org) => [workflow(org)] });
    h.deps.db.query.eventSchemaTable.findMany = (async () => [
      {
        id: "schema-own",
        name: "order.created",
        version: 1,
        organizationId: h.organizationId,
        enforcement: "strict",
        payloadSchema: {
          type: "object",
          required: ["mustExist"],
          properties: { mustExist: { type: "string" } },
        },
      },
    ]) as never;

    await routeEvent(h.event({ schemaId: "order.created" }), h.deps);

    expect(h.executes()).toHaveLength(0);
  });
});
