/**
 * A collect step that no event could ever complete must fail, not leave its
 * run waiting forever, and a correlation value that cannot be turned into a
 * cache key must not break matching for an event's other values.
 *
 * Cache keys are URI-encoded, and `encodeURIComponent` throws on a lone
 * surrogate (a half of a UTF-16 pair with no partner), which event data can
 * carry
 */

import { describe, expect, it } from "bun:test";

import { ValidationError } from "lib/errors";
import { matchEvent, registerCollect } from "../dsl/collect-state";
import { createExecutionContext, executeStep } from "../dsl/executor";

import type { PendingCollect } from "../dsl/collect-state";
import type { Step, WorkflowDefinition } from "../dsl/types";
import type { OmniEvent } from "../events/types";

const LONE_SURROGATE = "\ud800";

/** Records the commands sent, answers like an empty cache */
const recordingCache = (keyPaths: string[]) => {
  const evals: unknown[][] = [];
  return {
    evals,
    cache: {
      eval: async (...args: unknown[]) => {
        evals.push(args);
        return JSON.stringify({ completed: [], timedOut: [] });
      },
      sadd: async () => 1,
      smembers: async () => keyPaths,
    } as never,
  };
};

const pending = (overrides: Partial<PendingCollect> = {}): PendingCollect => ({
  workflowRunId: "run-a",
  organizationId: "org-a",
  stepId: "collect",
  events: [{ name: "paid", sourcePattern: "*", typePattern: "order.paid" }],
  mode: "all",
  correlationKey: "orderId",
  correlationValue: "o-1",
  receivedEvents: {},
  timeout: Date.now() + 60_000,
  ...overrides,
});

const event = (data: Record<string, unknown>): OmniEvent => ({
  id: "evt-1",
  type: "order.paid",
  source: "shop",
  data,
  timestamp: "2026-12-19T00:00:00Z",
  organizationId: "org-a",
});

describe("collect step that no event could complete", () => {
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

  it("fails the step when the run has no organization", async () => {
    const run = executeStep(
      { version: "1.0", steps: [collectStep], edges: [] } as WorkflowDefinition,
      collectStep,
      createExecutionContext("wf-1", "run-1", { data: { orderId: "o-1" } }),
    );

    await expect(run).rejects.toThrow("no organization");
  });

  it("refuses to register a collect with no organization", async () => {
    const { cache, evals } = recordingCache(["orderId"]);

    await expect(
      registerCollect(pending({ organizationId: undefined }), cache),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(evals).toHaveLength(0);
  });

  it("refuses to register a correlation value that cannot be keyed", async () => {
    const { cache, evals } = recordingCache(["orderId"]);

    await expect(
      registerCollect(pending({ correlationValue: LONE_SURROGATE }), cache),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(evals).toHaveLength(0);
  });
});

describe("matching an event with a value that cannot be keyed", () => {
  it("skips that value and still checks the event's other values", async () => {
    const { cache, evals } = recordingCache(["orderId", "customerId"]);

    const result = await matchEvent(
      event({ orderId: LONE_SURROGATE, customerId: "c-1" }),
      cache,
    );

    expect(result).toEqual({ completed: [], timedOut: [] });
    expect(evals).toHaveLength(1);
    expect(evals[0]?.[2]).toBe("vortex:collect:org-a:c-1");
  });
});
