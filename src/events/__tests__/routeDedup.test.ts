import { describe, expect, it } from "bun:test";

import routeEvent from "../router";
import { makeFakeRedis } from "./fakeRedis";

import type { EventSubscription } from "db/schema";
import type { RouterDeps } from "../router";
import type { OmniEvent } from "../types";

/**
 * routeEvent's dedup lifecycle against a fake database and a fake Redis: the
 * event is only remembered as processed once its subscription deliveries are
 * recorded, and any failure leaves it retryable
 */

let orgCounter = 0;

/** Each test uses its own org so the subscription cache never carries over */
const makeEvent = (organizationId: string): OmniEvent => ({
  id: "evt-1",
  type: "aether.billing.suspended",
  source: "omni.aether",
  data: { workspaceId: "w1" },
  timestamp: "2026-11-29T00:00:00Z",
  organizationId,
});

const SUBSCRIPTION = {
  id: "sub-1",
  typePattern: "aether.billing.*",
  sourcePattern: null,
} as unknown as EventSubscription;

const makeHarness = () => {
  const organizationId = `org-${++orgCounter}`;
  const redis = makeFakeRedis();
  const recorded: { eventId: string; subscriptionIds: string[] }[] = [];
  let lookup: () => Promise<EventSubscription[]> = async () => [SUBSCRIPTION];
  let record: () => Promise<void> = async () => {};

  const db = {
    insert: () => ({ values: () => Promise.resolve() }),
    query: { eventRoutingRuleTable: { findMany: async () => [] } },
    select: () => ({ from: () => ({ where: () => lookup() }) }),
  } as unknown as RouterDeps["db"];

  const deps: RouterDeps = {
    db,
    hatchet: {} as RouterDeps["hatchet"],
    cache: redis.cache,
    queueDeliveries: async (event, subscriptions) => {
      await record();
      recorded.push({
        eventId: event.id,
        subscriptionIds: subscriptions.map((sub) => sub.id),
      });
      return { attempts: Promise.resolve() };
    },
    routeTimeoutMs: 1_000,
  };

  return {
    organizationId,
    event: makeEvent(organizationId),
    deps,
    redis,
    recorded,
    doneWrites: () => redis.setCalls.filter((call) => call.value === "done"),
    setLookup: (fn: typeof lookup) => {
      lookup = fn;
    },
    setRecord: (fn: typeof record) => {
      record = fn;
    },
  };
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

  it("a failed subscription lookup surfaces, leaves no done key, and the redelivery is processed", async () => {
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
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.setRecord(() => gate);

    const first = routeEvent(h.event, h.deps);
    // Let the first route claim the event and reach the recording step
    await Bun.sleep(0);
    await routeEvent(h.event, h.deps);
    expect(h.recorded).toHaveLength(0);

    release();
    await first;
    expect(h.recorded).toHaveLength(1);
    expect(h.doneWrites()).toHaveLength(1);
  });

  it("a timeout after the claim releases it so a retry is processed", async () => {
    const h = makeHarness();
    h.deps.routeTimeoutMs = 10;
    let finish!: () => void;
    h.setRecord(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );

    await expect(routeEvent(h.event, h.deps)).rejects.toThrow(
      "timed out after 10ms",
    );
    expect(h.redis.keys()).toEqual([]);

    // The hung run finishing late must not mark the event done
    finish();
    await Bun.sleep(0);
    expect(h.doneWrites()).toHaveLength(0);

    h.setRecord(async () => {});
    await routeEvent(h.event, h.deps);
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
