/**
 * Subworkflow and Rivet graph tenancy tests.
 *
 * A subworkflow step used to load ANY workflow by id and run it (the builtin
 * plugin even ran it as the target's own org), and a Rivet step loaded any
 * org's stored graph by id. These tests assert both lookups are scoped to the
 * executing workflow's org and fail closed without one
 */

import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

import * as schema from "../db/schema";

import type { PluginContext } from "../plugins/types";

/**
 * A recorded query predicate. Other test files replace `drizzle-orm` and
 * `db/schema` process-wide (Bun module mocks persist across files), so these
 * tests record the predicates rather than render them through drizzle, which
 * keeps them independent of file order
 */
type Predicate =
  | { op: "eq"; col: unknown; val: unknown }
  | { op: "and"; conds: Predicate[] };

// Snapshot, not the live namespace: the mock rewrites the namespace in place,
// so restoring to it would keep the mock
const drizzle = { ...(await import("drizzle-orm")) };
mock.module("drizzle-orm", () => ({
  ...drizzle,
  eq: (col: unknown, val: unknown): Predicate => ({ op: "eq", col, val }),
  and: (...conds: Predicate[]): Predicate => ({ op: "and", conds }),
}));
afterAll(() => {
  mock.module("drizzle-orm", () => drizzle);
  mock.module("db", () => actualDb);
});

const whereClauses: Predicate[] = [];
const fakeDb = {
  select: () => ({
    from: () => ({
      where: (clause: Predicate) => {
        whereClauses.push(clause);
        return { limit: async () => [] };
      },
    }),
  }),
};

const actualDb = { ...(await import("db")) };
mock.module("db", () => ({
  ...actualDb,
  getDb: () => fakeDb,
  getPgPool: () => {
    throw new Error("no database in tests");
  },
  db: fakeDb,
  schema,
}));

// Must be imported AFTER mock.module
const { subworkflowPlugin } = await import("../plugins/builtin/subworkflow");
const { createExecutionContext, executeStep } = await import("../dsl/executor");
const { LocalExecutor } = await import("../executor/adapters/local");
const { initializeWorkflow } = await import("../workflows/temporal/activities");
const { rivetGraphTable, workflowTable } = await import("../db/schema");

/** Flatten a recorded predicate into its `eq` terms */
const eqTerms = (clause: Predicate): { col: unknown; val: unknown }[] =>
  clause.op === "eq"
    ? [{ col: clause.col, val: clause.val }]
    : clause.conds.flatMap(eqTerms);

/** Values compared in a predicate, in order */
const params = (clause: Predicate) => eqTerms(clause).map((t) => t.val);

/** True when the predicate compares `col` to `val` */
const compares = (clause: Predicate, col: unknown, val: unknown) =>
  eqTerms(clause).some((t) => t.col === col && t.val === val);

const ORG_A = "org-a";

const pluginContext = (organizationId?: string): PluginContext => ({
  workflowId: "wf-caller",
  runId: "run-1",
  stepId: "step-1",
  organizationId,
  config: {},
  secrets: {},
});

const run = subworkflowPlugin.actions.execute.handler;

describe("subworkflow plugin", () => {
  beforeEach(() => {
    whereClauses.length = 0;
  });

  it("scopes the target lookup to the caller's org", async () => {
    const result = await run(
      { workflowId: "wf-other-org", inputs: {} },
      pluginContext(ORG_A),
    );

    // Another org's id reads as not found
    expect(result.success).toBe(false);
    expect(result.error).toContain("Subworkflow not found");
    expect(whereClauses).toHaveLength(1);
    expect(params(whereClauses[0])).toEqual(["wf-other-org", ORG_A]);
    expect(compares(whereClauses[0], workflowTable.organizationId, ORG_A)).toBe(
      true,
    );
  });

  it("fails closed without an org and never queries", async () => {
    const result = await run(
      { workflowId: "wf-any", inputs: {} },
      pluginContext(undefined),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Subworkflow not found");
    expect(whereClauses).toHaveLength(0);
  });
});

describe("DSL subworkflow and rivet steps", () => {
  beforeEach(() => {
    whereClauses.length = 0;
  });

  const def = { steps: [] } as unknown as Parameters<typeof executeStep>[0];

  it("scopes the subworkflow lookup to the run's org", async () => {
    const ctx = createExecutionContext("wf-caller", "run-1", {}, ORG_A);
    const step = {
      id: "sub",
      type: "subworkflow",
      subworkflow: { workflowId: "wf-other-org", inputs: {} },
    } as unknown as Parameters<typeof executeStep>[1];

    await expect(executeStep(def, step, ctx)).rejects.toThrow(
      "Subworkflow not found",
    );
    expect(params(whereClauses[0])).toEqual(["wf-other-org", ORG_A]);
    expect(compares(whereClauses[0], workflowTable.organizationId, ORG_A)).toBe(
      true,
    );
  });

  it("refuses a subworkflow step without an org", async () => {
    const ctx = createExecutionContext("wf-caller", "run-1", {});
    const step = {
      id: "sub",
      type: "subworkflow",
      subworkflow: { workflowId: "wf-any", inputs: {} },
    } as unknown as Parameters<typeof executeStep>[1];

    await expect(executeStep(def, step, ctx)).rejects.toThrow(
      "Subworkflow not found",
    );
    expect(whereClauses).toHaveLength(0);
  });

  it("scopes a stored Rivet graph lookup to the run's org", async () => {
    const ctx = createExecutionContext("wf-caller", "run-1", {}, ORG_A);
    const step = {
      id: "graph",
      type: "rivet",
      rivet: { graphId: "graph-other-org" },
    } as unknown as Parameters<typeof executeStep>[1];

    await expect(executeStep(def, step, ctx)).rejects.toThrow(
      "Rivet graph not found",
    );
    expect(params(whereClauses[0])).toEqual(["graph-other-org", ORG_A]);
    expect(
      compares(whereClauses[0], rivetGraphTable.organizationId, ORG_A),
    ).toBe(true);
  });
});

describe("executors carry the run's org", () => {
  beforeEach(() => {
    whereClauses.length = 0;
  });

  const definition = {
    name: "caller",
    version: "1.0",
    steps: [
      {
        id: "sub",
        type: "subworkflow",
        subworkflow: { workflowId: "wf-target", inputs: {} },
      },
    ],
    edges: [],
  };

  it("the local executor runs org-scoped steps for the given org", async () => {
    const executor = new LocalExecutor();
    await executor.execute(
      definition as unknown as Parameters<typeof executor.execute>[0],
      {},
      { organizationId: ORG_A, waitForCompletion: true },
    );

    expect(whereClauses).toHaveLength(1);
    expect(params(whereClauses[0])).toEqual(["wf-target", ORG_A]);
  });

  it("the Temporal initializer puts the org on the context", async () => {
    const { context } = await initializeWorkflow({
      runId: "run-1",
      triggerData: {},
      definition,
      organizationId: ORG_A,
    });
    expect(context.organizationId).toBe(ORG_A);
  });
});
