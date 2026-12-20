/**
 * A pending collect step only takes events from its own run's organization.
 * Another organization's event that happens to carry the same correlation
 * value (an order id, a customer id) must neither fill it nor time it out.
 *
 * The match runs as a Lua script inside Valkey, so the behavioral tests need a
 * real server at `CACHE_URL` and are skipped without one. The argument tests
 * run everywhere
 */

import { afterAll, describe, expect, it } from "bun:test";

import Redis from "iovalkey";

import { matchEvent, registerCollect } from "../dsl/collect-state";

import type { PendingCollect } from "../dsl/collect-state";
import type { OmniEvent } from "../events/types";

const pending = (overrides: Partial<PendingCollect> = {}): PendingCollect => ({
  workflowRunId: "run-a",
  organizationId: "org-a",
  stepId: "collect",
  events: [{ name: "paid", sourcePattern: "*", typePattern: "order.paid" }],
  mode: "all",
  correlationKey: "orderId",
  correlationValue: `o-${crypto.randomUUID()}`,
  receivedEvents: {},
  timeout: Date.now() + 60_000,
  ...overrides,
});

const event = (
  organizationId: string,
  orderId: string,
  overrides: Partial<OmniEvent> = {},
): OmniEvent => ({
  id: `evt-${crypto.randomUUID()}`,
  type: "order.paid",
  source: "shop",
  data: { orderId },
  timestamp: "2026-12-19T00:00:00Z",
  organizationId,
  ...overrides,
});

/** Records the commands sent, answers like an empty cache */
const recordingCache = () => {
  const evals: unknown[][] = [];
  return {
    evals,
    cache: {
      eval: async (...args: unknown[]) => {
        evals.push(args);
        return JSON.stringify({ completed: [], timedOut: [] });
      },
      sadd: async () => 1,
      smembers: async () => ["orderId"],
    } as never,
  };
};

describe("collect state arguments", () => {
  it("stores the run's organization with the pending collect", async () => {
    const { cache, evals } = recordingCache();

    await registerCollect(pending(), cache);

    expect(JSON.parse(String(evals[0]?.[3])).organizationId).toBe("org-a");
  });

  it("matches with the event's organization", async () => {
    const { cache, evals } = recordingCache();

    await matchEvent(event("org-b", "o-1"), cache);

    expect(evals[0]?.at(-1)).toBe("org-b");
  });

  it("does not register a collect without an organization", async () => {
    const { cache, evals } = recordingCache();

    await expect(
      registerCollect(pending({ organizationId: undefined }), cache),
    ).rejects.toThrow();

    expect(evals).toHaveLength(0);
  });

  it("matches nothing for an event without an organization", async () => {
    const { cache, evals } = recordingCache();

    await matchEvent(event("", "o-1"), cache);

    expect(evals).toHaveLength(0);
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

describe.skipIf(!valkey)("collect matching in Valkey", () => {
  it("another organization's event with the same value is ignored", async () => {
    const collect = pending();
    await registerCollect(collect, valkey);

    const foreign = await matchEvent(
      event("org-b", collect.correlationValue),
      valkey,
    );
    expect(foreign).toEqual({ completed: [], timedOut: [] });

    const own = await matchEvent(
      event("org-a", collect.correlationValue),
      valkey,
    );
    expect(own.completed.map((c) => c.workflowRunId)).toEqual(["run-a"]);
  });

  it("another organization's event does not time out the collect", async () => {
    const collect = pending({ timeout: Date.now() - 1 });
    await registerCollect(collect, valkey);

    const foreign = await matchEvent(
      event("org-b", collect.correlationValue),
      valkey,
    );
    expect(foreign.timedOut).toEqual([]);

    const own = await matchEvent(
      event("org-a", collect.correlationValue),
      valkey,
    );
    expect(own.timedOut.map((t) => t.workflowRunId)).toEqual(["run-a"]);
  });

  it("a collect registered without an organization never matches", async () => {
    const collect = pending({ organizationId: undefined });
    await expect(registerCollect(collect, valkey)).rejects.toThrow();

    const result = await matchEvent(
      event("org-a", collect.correlationValue),
      valkey,
    );
    expect(result).toEqual({ completed: [], timedOut: [] });
  });
});
