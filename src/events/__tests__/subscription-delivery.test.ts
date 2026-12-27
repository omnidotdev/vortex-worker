import { describe, expect, it, spyOn } from "bun:test";

import {
  subscriptionDeliveryAttemptTable,
  subscriptionDeliveryTable,
} from "db/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import jsonata from "jsonata";
import { Pool } from "pg";

import { OutboundRequestBlockedError } from "lib/ssrf";
import {
  DELETION_MAX_ATTEMPTS_CAP,
  DeliveryRecordError,
  MAX_ATTEMPTS_CAP,
  backoffDelayMs,
  buildPayloadBody,
  classifyError,
  deliverToSubscriptions,
  maxAttemptsFor,
  processDueDeliveries,
  queueSubscriptionDeliveries,
  toEventSnapshot,
} from "../subscription-delivery";
import { sealLikeApi } from "./sealLikeApi";

import type { EventSubscription } from "db/schema";
import type { OpsAlert } from "lib/alerts/opsAlert";
import type {
  DeliveryDeps,
  DeliveryRecord,
  DeliveryStore,
} from "../subscription-delivery";
import type { OmniEvent } from "../types";

const ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";

/** The production IDP transform shape (JSONata object constructor) */
const IDP_TRANSFORM = `{
  "eventType": $substringAfter(type, "gatekeeper."),
  "organizationId": data.organizationId,
  "userId": data.userId,
  "deletedAt": $now()
}`;

const makeEvent = (overrides: Partial<OmniEvent> = {}): OmniEvent => ({
  id: "811cec68-8d78-4d3c-a690-d6573640f3ba",
  type: "gatekeeper.user.deleted",
  source: "omni.gatekeeper",
  subject: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc",
  data: { userId: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc" },
  timestamp: "2026-11-29T23:36:22.893Z",
  organizationId: ORG,
  ...overrides,
});

const makeSubscription = (
  overrides: Partial<EventSubscription> = {},
): EventSubscription => ({
  id: "3de84118-11f3-4aac-aa31-3d2eaf4f54ef",
  organizationId: ORG,
  name: "synapse-idp-user-deleted",
  description: null,
  condition: null,
  sourcePattern: null,
  typePattern: "gatekeeper.user.deleted",
  targetUrl: "https://api.synapse.example/webhooks/idp",
  hmacSecret: "test-secret",
  signatureHeader: "x-idp-signature",
  transform: IDP_TRANSFORM,
  payloadMode: "envelope",
  maxRetries: 2,
  initialBackoffMs: 1000,
  backoffMultiplier: 2,
  enabled: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

type Captured = {
  url: string;
  headers: Record<string, string>;
  body: string;
};

/** In-memory store plus a scripted transport */
const makeHarness = (responses: Array<number | Error>) => {
  const deliveries = new Map<string, Record<string, unknown>>();
  const attempts: Record<string, unknown>[] = [];
  const requests: Captured[] = [];
  const alerts: OpsAlert[] = [];
  const subscriptions = new Map<string, EventSubscription>();
  let clock = new Date("2026-11-30T00:00:00.000Z").getTime();
  let nextId = 0;

  const store: DeliveryStore = {
    createDelivery: async (values) => {
      // Same "already recorded for this event" rule as the database store
      const exists = [...deliveries.values()].some(
        (d) =>
          d.subscriptionId === values.subscriptionId &&
          d.eventId === values.eventId,
      );
      if (exists) return null;
      const id = `delivery-${++nextId}`;
      deliveries.set(id, {
        id,
        ...values,
        status: "queued",
        attempts: 0,
        payload: null,
      });
      return { id };
    },
    recordAttempt: async (values) => {
      attempts.push(values);
    },
    updateDelivery: async (id, expectedAttempts, patch) => {
      const row = deliveries.get(id);
      if (!row) throw new Error(`no delivery ${id}`);
      // Same guard as the database store
      if (
        !["queued", "pending"].includes(String(row.status)) ||
        row.attempts !== expectedAttempts
      ) {
        return false;
      }
      Object.assign(row, patch);
      return true;
    },
    claimDue: async (now, leaseUntil) => {
      const due = [...deliveries.values()].filter(
        (d) =>
          ["queued", "pending"].includes(String(d.status)) &&
          typeof d.nextRetryAt === "string" &&
          new Date(d.nextRetryAt).getTime() <= now.getTime(),
      );
      for (const d of due) d.nextRetryAt = leaseUntil.toISOString();
      return due as unknown as DeliveryRecord[];
    },
    getSubscription: async (id) => subscriptions.get(id),
  };

  const send = (async (url: string | URL, init: RequestInit = {}) => {
    requests.push({
      url: String(url),
      headers: init.headers as Record<string, string>,
      body: String(init.body),
    });
    const next = responses.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response("{}", { status: next });
  }) as DeliveryDeps["send"];

  const deps: DeliveryDeps = {
    store,
    send,
    now: () => new Date(clock),
    random: () => 0.5,
    alert: async (alert) => {
      alerts.push(alert);
      return "sent";
    },
  };

  return {
    deps,
    deliveries,
    attempts,
    requests,
    alerts,
    subscriptions,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

describe("delivery rows survive the ORM for transformed payloads", () => {
  it("JSONata results are null-prototype objects (the original failure)", async () => {
    const result = await jsonata(IDP_TRANSFORM).evaluate({
      type: "gatekeeper.user.deleted",
      data: { userId: "u1" },
    });
    expect(Object.getPrototypeOf(result)).toBeNull();

    // Handing such a value to drizzle's values() throws before any SQL runs,
    // which is how every transformed delivery lost its row
    const db = drizzle({
      client: new Pool({ connectionString: "postgres://x@127.0.0.1:1/x" }),
    });
    expect(() =>
      db
        .insert(subscriptionDeliveryTable)
        .values({
          subscriptionId: "s",
          eventId: "e",
          eventType: "t",
          organizationId: ORG,
          payload: result,
        })
        .toSQL(),
    ).toThrow();
  });

  it("the row values the engine writes build valid SQL", async () => {
    const h = makeHarness([200]);
    const sub = makeSubscription();
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);

    const db = drizzle({
      client: new Pool({ connectionString: "postgres://x@127.0.0.1:1/x" }),
    });
    const [row] = [...h.deliveries.values()];
    const { id: _id, ...insertValues } = row as Record<string, unknown>;
    expect(() =>
      db
        .insert(subscriptionDeliveryTable)
        // biome-ignore lint/suspicious/noExplicitAny: exercising the ORM with the captured row
        .values(insertValues as any)
        .toSQL(),
    ).not.toThrow();
    expect(() =>
      db
        .insert(subscriptionDeliveryAttemptTable)
        // biome-ignore lint/suspicious/noExplicitAny: exercising the ORM with the captured row
        .values(h.attempts[0] as any)
        .toSQL(),
    ).not.toThrow();
  });
});

describe("deliverToSubscriptions", () => {
  it("records a delivered row and one succeeded attempt for a transform subscription", async () => {
    const h = makeHarness([200]);
    await deliverToSubscriptions(makeEvent(), [makeSubscription()], h.deps);

    expect(h.requests).toHaveLength(1);
    expect(JSON.parse(h.requests[0]!.body)).toMatchObject({
      eventType: "user.deleted",
      userId: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc",
    });

    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({
      status: "delivered",
      attempts: 1,
      httpStatus: 200,
      eventId: "811cec68-8d78-4d3c-a690-d6573640f3ba",
    });
    expect(h.attempts).toEqual([
      expect.objectContaining({
        attempt: 1,
        outcome: "succeeded",
        httpStatus: 200,
        errorClass: null,
      }),
    ]);
    expect(h.alerts).toHaveLength(0);
  });

  it("never stores the request body, headers, or secret", async () => {
    const h = makeHarness([503]);
    await deliverToSubscriptions(makeEvent(), [makeSubscription()], h.deps);

    const stored = JSON.stringify([...h.deliveries.values(), ...h.attempts]);
    const [row] = [...h.deliveries.values()];
    expect(row?.payload).toBeNull();
    expect(stored).not.toContain("test-secret");
    expect(stored).not.toContain(h.requests[0]!.headers["x-idp-signature"]);
    expect(stored).not.toContain('"eventType":"user.deleted"');
  });

  it("sends stable event and delivery ids on every attempt", async () => {
    const h = makeHarness([503, 200]);
    const sub = makeSubscription();
    h.subscriptions.set(sub.id, sub);
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);
    h.advance(60_000);
    await processDueDeliveries(h.deps);

    expect(h.requests).toHaveLength(2);
    const [first, second] = h.requests;
    expect(first!.headers["X-Vortex-Event-Id"]).toBe(
      "811cec68-8d78-4d3c-a690-d6573640f3ba",
    );
    expect(second!.headers["X-Vortex-Event-Id"]).toBe(
      first!.headers["X-Vortex-Event-Id"],
    );
    expect(second!.headers["X-Vortex-Delivery-Id"]).toBe(
      first!.headers["X-Vortex-Delivery-Id"],
    );
    expect(first!.headers["X-Vortex-Delivery-Attempt"]).toBe("1");
    expect(second!.headers["X-Vortex-Delivery-Attempt"]).toBe("2");
  });

  it("retries with backoff, then dead-letters after the last attempt", async () => {
    // maxRetries 2 => 3 attempts in total
    const h = makeHarness([503, 503, 500]);
    const sub = makeSubscription({ maxRetries: 2 });
    h.subscriptions.set(sub.id, sub);
    await deliverToSubscriptions(
      makeEvent({ type: "gatekeeper.user.updated" }),
      [sub],
      h.deps,
    );

    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({
      status: "queued",
      attempts: 1,
      errorClass: "http_5xx",
    });
    expect(row?.nextRetryAt).toBe("2026-11-30T00:00:01.000Z");

    // Not due yet: nothing is attempted
    await processDueDeliveries(h.deps);
    expect(h.requests).toHaveLength(1);

    h.advance(1_000);
    await processDueDeliveries(h.deps);
    expect(row).toMatchObject({ status: "queued", attempts: 2 });
    expect(row?.nextRetryAt).toBe("2026-11-30T00:00:03.000Z");
    // A retry still to come is not a give-up
    expect(h.alerts).toHaveLength(0);

    h.advance(2_000);
    await processDueDeliveries(h.deps);
    expect(row).toMatchObject({
      status: "dlq",
      attempts: 3,
      httpStatus: 500,
      errorClass: "http_5xx",
      nextRetryAt: null,
    });

    // The give-up reaches the operators, keyed by subscription
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toMatchObject({
      key: `delivery-dlq:${sub.id}`,
      subject: `Vortex gave up delivering gatekeeper.user.updated to ${sub.name}`,
    });
    const body = h.alerts[0]!.lines.join("\n");
    expect(body).toContain("after 3 attempts: HTTP 500 (http_5xx)");
    expect(body).toContain(`Workspace: ${ORG}`);
    expect(body).toContain("HTTP status: 500");
    // Never the target, its secret, or the payload
    expect(body).not.toContain(sub.targetUrl);
    expect(body).not.toContain("test-secret");
    expect(body).not.toContain("0d0eacd3-19e0-4d16-9a3b-0085266f3cdc");

    h.advance(3_600_000);
    await processDueDeliveries(h.deps);
    expect(h.requests).toHaveLength(3);
    expect(h.attempts.map((a) => [a.attempt, a.outcome, a.httpStatus])).toEqual(
      [
        [1, "failed", 503],
        [2, "failed", 503],
        [3, "failed", 500],
      ],
    );
  });

  it("dead-letters a blocked target without retrying", async () => {
    const h = makeHarness([
      new OutboundRequestBlockedError("blocked", "internal"),
    ]);
    await deliverToSubscriptions(
      makeEvent({ type: "gatekeeper.user.updated" }),
      [makeSubscription()],
      h.deps,
    );
    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({ status: "dlq", errorClass: "blocked" });
    expect(h.alerts.map((alert) => alert.key)).toEqual([
      `delivery-dlq:${makeSubscription().id}`,
    ]);
  });

  it("flattens a tenant-chosen subscription name before it goes into an alert subject", async () => {
    const h = makeHarness([
      new OutboundRequestBlockedError("blocked", "internal"),
    ]);
    await deliverToSubscriptions(
      makeEvent(),
      [
        makeSubscription({
          name: `orders\r\nBcc: x@example.com${"a".repeat(200)}`,
        }),
      ],
      h.deps,
    );
    const subject = h.alerts[0]!.subject;
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject.length).toBeLessThan(200);
  });

  it("dead-letters a transform failure without sending", async () => {
    const h = makeHarness([]);
    await deliverToSubscriptions(
      makeEvent(),
      [makeSubscription({ transform: "$error('boom')" })],
      h.deps,
    );
    expect(h.requests).toHaveLength(0);
    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({ status: "dlq", errorClass: "payload" });
    expect(String(row?.error)).not.toContain("boom");
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]!.lines.join("\n")).not.toContain("boom");
  });

  it("fails the event instead of sending untracked when a delivery cannot be recorded", async () => {
    const h = makeHarness([200]);
    h.deps.store.createDelivery = async () => {
      throw new Error("db down");
    };
    await expect(
      deliverToSubscriptions(makeEvent(), [makeSubscription()], h.deps),
    ).rejects.toBeInstanceOf(DeliveryRecordError);
    expect(h.requests).toHaveLength(0);
  });

  it("still attempts the recorded deliveries when another one fails to record", async () => {
    const h = makeHarness([200]);
    const create = h.deps.store.createDelivery;
    h.deps.store.createDelivery = async (values) => {
      if (values.subscriptionId === "b") throw new Error("db down");
      return create(values);
    };
    const err = await deliverToSubscriptions(
      makeEvent(),
      [
        makeSubscription({ id: "a", name: "a" }),
        makeSubscription({ id: "b", name: "b" }),
      ],
      h.deps,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeliveryRecordError);
    expect((err as DeliveryRecordError).failed).toBe(1);
    await (err as DeliveryRecordError).attempts;
    expect(h.requests).toHaveLength(1);
    expect([...h.deliveries.values()][0]).toMatchObject({
      subscriptionId: "a",
      status: "delivered",
    });
  });

  it("delivers to every subscription independently", async () => {
    const h = makeHarness([200, 500]);
    await deliverToSubscriptions(
      makeEvent(),
      [
        makeSubscription({ id: "a", name: "a" }),
        makeSubscription({ id: "b", name: "b" }),
      ],
      h.deps,
    );
    expect(h.deliveries.size).toBe(2);
    expect(h.attempts).toHaveLength(2);
  });
});

describe("queueSubscriptionDeliveries", () => {
  it("resolves once every delivery is recorded, before the attempts settle", async () => {
    const h = makeHarness([]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = h.deps.send;
    h.deps.send = (async (...args: Parameters<typeof send>) => {
      await gate;
      return send(...args);
    }) as typeof send;

    const { attempts } = await queueSubscriptionDeliveries(
      makeEvent(),
      [makeSubscription()],
      h.deps,
    );
    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({ status: "queued", attempts: 0 });

    release();
    await attempts;
    expect(row).toMatchObject({ status: "delivered", attempts: 1 });
  });

  it("a retried event skips subscriptions it already recorded", async () => {
    const h = makeHarness([200, 200]);
    const a = makeSubscription({ id: "a", name: "a" });
    const b = makeSubscription({ id: "b", name: "b" });
    const create = h.deps.store.createDelivery;
    let failB = true;
    h.deps.store.createDelivery = async (values) => {
      if (values.subscriptionId === "b" && failB) throw new Error("db down");
      return create(values);
    };

    const err = await queueSubscriptionDeliveries(
      makeEvent(),
      [a, b],
      h.deps,
    ).catch((e: unknown) => e);
    await (err as DeliveryRecordError).attempts;

    failB = false;
    const { attempts } = await queueSubscriptionDeliveries(
      makeEvent(),
      [a, b],
      h.deps,
    );
    await attempts;

    expect(
      [...h.deliveries.values()].map((d) => d.subscriptionId).sort(),
    ).toEqual(["a", "b"]);
    expect(h.requests).toHaveLength(2);
  });

  it("records nothing and resolves for no subscriptions", async () => {
    const h = makeHarness([]);
    const { attempts } = await queueSubscriptionDeliveries(
      makeEvent(),
      [],
      h.deps,
    );
    await attempts;
    expect(h.deliveries.size).toBe(0);
  });
});

describe("processDueDeliveries", () => {
  it("abandons a delivery whose subscription was disabled", async () => {
    const h = makeHarness([503]);
    const sub = makeSubscription();
    h.subscriptions.set(sub.id, { ...sub, enabled: false });
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);
    h.advance(60_000);
    await processDueDeliveries(h.deps);
    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({ status: "failed", errorClass: "unavailable" });
    expect(h.requests).toHaveLength(1);
  });

  it("delivers a queued redelivery from its event snapshot", async () => {
    const h = makeHarness([200]);
    const sub = makeSubscription();
    h.subscriptions.set(sub.id, sub);
    h.deliveries.set("queued", {
      id: "queued",
      subscriptionId: sub.id,
      eventId: "9bae786a-7453-4c76-bfc1-25f3c3a8c7c5",
      eventType: "gatekeeper.user.deleted",
      organizationId: ORG,
      event: toEventSnapshot(
        makeEvent({ id: "9bae786a-7453-4c76-bfc1-25f3c3a8c7c5" }),
      ),
      payload: null,
      status: "queued",
      attempts: 0,
      nextRetryAt: "2026-11-30T00:00:00.000Z",
    });

    await processDueDeliveries(h.deps);

    expect(h.requests[0]!.headers["X-Vortex-Event-Id"]).toBe(
      "9bae786a-7453-4c76-bfc1-25f3c3a8c7c5",
    );
    expect(h.deliveries.get("queued")).toMatchObject({
      status: "delivered",
      attempts: 1,
    });
  });

  it("resends a legacy row's stored body", async () => {
    const h = makeHarness([200]);
    const sub = makeSubscription();
    h.subscriptions.set(sub.id, sub);
    h.deliveries.set("legacy", {
      id: "legacy",
      subscriptionId: sub.id,
      eventId: "e",
      eventType: "gatekeeper.user.deleted",
      organizationId: ORG,
      event: null,
      payload: { eventType: "user.deleted", userId: "u" },
      status: "pending",
      attempts: 1,
      nextRetryAt: "2026-11-30T00:00:00.000Z",
    });
    await processDueDeliveries(h.deps);
    expect(JSON.parse(h.requests[0]!.body)).toEqual({
      eventType: "user.deleted",
      userId: "u",
    });
    expect(h.deliveries.get("legacy")).toMatchObject({
      status: "delivered",
      attempts: 2,
    });
  });
});

describe("failure handling", () => {
  it("retries a target whose hostname did not resolve", async () => {
    const h = makeHarness([
      new OutboundRequestBlockedError("no answer", "unresolvable"),
    ]);
    await deliverToSubscriptions(makeEvent(), [makeSubscription()], h.deps);
    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({
      status: "queued",
      attempts: 1,
      errorClass: "network",
    });
  });

  it("treats a redirect as a failed attempt and never follows it", async () => {
    const h = makeHarness([302]);
    await deliverToSubscriptions(makeEvent(), [makeSubscription()], h.deps);
    expect(h.requests).toHaveLength(1);
    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({ status: "queued", errorClass: "http_other" });
  });

  it("asks the transport not to follow redirects", async () => {
    let seen: RequestInit | undefined;
    const h = makeHarness([200]);
    h.deps.send = (async (_url: string | URL, init: RequestInit = {}) => {
      seen = init;
      return new Response("", { status: 200 });
    }) as DeliveryDeps["send"];
    await deliverToSubscriptions(makeEvent(), [makeSubscription()], h.deps);
    expect(seen?.redirect).toBe("manual");
  });

  it("a stale writer cannot overwrite a settled delivery", async () => {
    const h = makeHarness([200]);
    const sub = makeSubscription();
    h.subscriptions.set(sub.id, sub);
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);
    const [row] = [...h.deliveries.values()];
    expect(row?.status).toBe("delivered");

    const written = await h.deps.store.updateDelivery(String(row?.id), 0, {
      status: "queued",
    });
    expect(written).toBe(false);
    expect(row?.status).toBe("delivered");
  });

  it("never logs the message of a failed store write", async () => {
    const h = makeHarness([200]);
    const secretish = "params: user@example.com";
    h.deps.store.createDelivery = async () => {
      throw Object.assign(new Error(`Failed query: insert ${secretish}`), {
        name: "DrizzleQueryError",
      });
    };
    const lines: string[] = [];
    const error = spyOn(console, "error").mockImplementation((line) => {
      lines.push(String(line));
    });
    try {
      process.env.LOG_LEVEL = "debug";
      await deliverToSubscriptions(
        makeEvent(),
        [makeSubscription()],
        h.deps,
      ).catch(() => {});
    } finally {
      error.mockRestore();
    }
    expect(lines.join("\n")).not.toContain("user@example.com");
  });

  it("abandons a delivery whose subscription moved to another organization", async () => {
    const h = makeHarness([503]);
    const sub = makeSubscription();
    h.subscriptions.set(sub.id, { ...sub, organizationId: "other-org" });
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);
    h.advance(60_000);
    await processDueDeliveries(h.deps);
    const [row] = [...h.deliveries.values()];
    expect(row).toMatchObject({ status: "failed", errorClass: "unavailable" });
    expect(h.requests).toHaveLength(1);
  });
});

describe("sealed targets", () => {
  const KEY = Buffer.alloc(32, 7).toString("base64");
  const TOKEN_URL =
    "https://hooks.slack.com/services/T0000/B0000/abcdefghijklmnopqrstWXYZ";

  const withKey = async (key: string | undefined, run: () => Promise<void>) => {
    const saved = process.env.ENCRYPTION_KEY;
    if (key === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = key;
    try {
      await run();
    } finally {
      if (saved === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = saved;
    }
  };

  it("opens a sealed target only for the outbound request", () =>
    withKey(KEY, async () => {
      const h = makeHarness([200]);
      await deliverToSubscriptions(
        makeEvent(),
        [makeSubscription({ targetUrl: sealLikeApi(TOKEN_URL, KEY) })],
        h.deps,
      );

      expect(h.requests.map((r) => r.url)).toEqual([TOKEN_URL]);
      const stored = JSON.stringify([...h.deliveries.values(), ...h.attempts]);
      expect(stored).not.toContain("hooks.slack.com");
      expect([...h.deliveries.values()][0]).toMatchObject({
        status: "delivered",
      });
    }));

  it("still delivers to a legacy plaintext target", () =>
    withKey(KEY, async () => {
      const h = makeHarness([200]);
      await deliverToSubscriptions(
        makeEvent(),
        [makeSubscription({ targetUrl: TOKEN_URL })],
        h.deps,
      );

      expect(h.requests.map((r) => r.url)).toEqual([TOKEN_URL]);
    }));

  it("retries, without sending, when the target cannot be opened", () =>
    withKey(undefined, async () => {
      const h = makeHarness([]);
      await deliverToSubscriptions(
        makeEvent(),
        [makeSubscription({ targetUrl: sealLikeApi(TOKEN_URL, KEY) })],
        h.deps,
      );

      expect(h.requests).toHaveLength(0);
      expect(h.attempts).toEqual([
        expect.objectContaining({
          outcome: "failed",
          errorClass: "target",
          error: "Target URL could not be decrypted",
        }),
      ]);
      expect([...h.deliveries.values()][0]).toMatchObject({
        status: "queued",
      });
    }));
});

describe("retry policy", () => {
  it("bounds total attempts", () => {
    const type = "halo.order.created";
    expect(maxAttemptsFor({ maxRetries: 0 }, type)).toBe(1);
    expect(maxAttemptsFor({ maxRetries: 5 }, type)).toBe(6);
    expect(maxAttemptsFor({ maxRetries: 1000 }, type)).toBe(MAX_ATTEMPTS_CAP);
    expect(maxAttemptsFor({ maxRetries: -3 }, type)).toBe(1);
  });

  it("allows more attempts for account and workspace deletions only", () => {
    for (const type of [
      "gatekeeper.user.deleted",
      "gatekeeper.organization.deleted",
    ]) {
      expect(maxAttemptsFor({ maxRetries: 5 }, type)).toBe(6);
      expect(maxAttemptsFor({ maxRetries: 28 }, type)).toBe(29);
      expect(maxAttemptsFor({ maxRetries: 1000 }, type)).toBe(
        DELETION_MAX_ATTEMPTS_CAP,
      );
    }
    expect(maxAttemptsFor({ maxRetries: 28 }, "gatekeeper.user.updated")).toBe(
      MAX_ATTEMPTS_CAP,
    );
  });

  it("backs off exponentially with a floor, a cap, and jitter", () => {
    const sub = { initialBackoffMs: 1000, backoffMultiplier: 2 };
    const mid = () => 0.5;
    expect(backoffDelayMs(1, sub, mid)).toBe(1000);
    expect(backoffDelayMs(2, sub, mid)).toBe(2000);
    expect(backoffDelayMs(5, sub, mid)).toBe(16000);
    expect(backoffDelayMs(40, sub, mid)).toBe(3_600_000);
    expect(backoffDelayMs(1, { ...sub, initialBackoffMs: 0 }, mid)).toBe(1000);
    expect(backoffDelayMs(2, sub, () => 0)).toBe(1600);
    expect(backoffDelayMs(2, sub, () => 1)).toBe(2400);
  });
});

describe("account and workspace deletions", () => {
  /** The policy vortex-api gives every deletion subscription */
  const policy = {
    maxRetries: 28,
    initialBackoffMs: 5_000,
    backoffMultiplier: 6,
  };
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;

  /**
   * Run the poller every minute for `hours`, dropping everything held in
   * memory between passes the way a restarted worker does
   */
  const poll = async (h: ReturnType<typeof makeHarness>, hours: number) => {
    for (let i = 0; i < hours * 60; i++) {
      h.advance(MINUTE);
      await processDueDeliveries({ ...h.deps });
    }
  };

  it("clears a short blip in seconds", async () => {
    const h = makeHarness([503, 200]);
    const sub = makeSubscription(policy);
    h.subscriptions.set(sub.id, sub);
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);

    h.advance(5_000);
    await processDueDeliveries(h.deps);

    expect([...h.deliveries.values()][0]).toMatchObject({
      status: "delivered",
      attempts: 2,
    });
  });

  it("outlasts an 18 hour outage, whatever the jitter", async () => {
    for (const random of [0, 0.5, 1]) {
      const h = makeHarness(Array(200).fill(503));
      h.deps.random = () => random;
      const sub = makeSubscription(policy);
      h.subscriptions.set(sub.id, sub);
      await deliverToSubscriptions(makeEvent(), [sub], h.deps);

      await poll(h, 18);
      const [row] = [...h.deliveries.values()];
      expect(row?.status).toBe("queued");
      expect(h.alerts.map((alert) => alert.key)).toEqual([
        `deletion-delivery-failing:${ORG}`,
      ]);

      // Back up: the next hourly attempt lands, for the same event
      h.deps.send = (async () =>
        new Response("{}", { status: 200 })) as DeliveryDeps["send"];
      await poll(h, 1.1);
      expect(row?.status).toBe("delivered");
    }
  });

  it("makes at most 29 attempts, about one an hour once it backs off", async () => {
    const h = makeHarness(Array(200).fill(503));
    const sub = makeSubscription(policy);
    h.subscriptions.set(sub.id, sub);
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);

    await poll(h, 48);

    expect([...h.deliveries.values()][0]).toMatchObject({
      status: "dlq",
      attempts: 29,
    });
    expect(h.requests).toHaveLength(29);
    const starts = h.attempts.map((a) => Date.parse(String(a.startedAt)));
    for (let i = 5; i < starts.length; i++)
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(HOUR);
  });

  it("a failing receiver leaves the other receivers' deliveries alone", async () => {
    const h = makeHarness([]);
    const down = makeSubscription({
      ...policy,
      id: "down",
      targetUrl: "https://down.example/webhooks/idp",
    });
    const up = makeSubscription({ ...policy, id: "up" });
    h.subscriptions.set(down.id, down).set(up.id, up);
    h.deps.send = (async (url: string | URL) =>
      new Response("{}", {
        status: String(url).includes("down") ? 503 : 200,
      })) as DeliveryDeps["send"];

    for (let i = 0; i < 30; i++)
      await deliverToSubscriptions(
        makeEvent({ id: `event-${i}` }),
        [down, up],
        h.deps,
      );
    await poll(h, 3);

    const rows = [...h.deliveries.values()];
    expect(
      rows.filter((r) => r.subscriptionId === "up").map((r) => r.attempts),
    ).toEqual(Array(30).fill(1));
    expect(
      rows
        .filter((r) => r.subscriptionId === "down")
        .every((r) => r.status === "queued"),
    ).toBe(true);
  });

  it("emails once while still failing after about 20 minutes, then once on giving up", async () => {
    for (const random of [0, 0.5, 1]) {
      const h = makeHarness(Array(200).fill(401));
      h.deps.random = () => random;
      const sub = makeSubscription(policy);
      h.subscriptions.set(sub.id, sub);
      await deliverToSubscriptions(makeEvent(), [sub], h.deps);

      await poll(h, 0.25);
      expect(h.alerts).toHaveLength(0);

      await poll(h, 0.25);
      expect(h.alerts.map((alert) => alert.key)).toEqual([
        `deletion-delivery-failing:${ORG}`,
      ]);
      expect(h.alerts[0]?.subject).toBe(
        "Vortex is still failing to deliver a deletion to synapse-idp-user-deleted",
      );
      const text = [h.alerts[0]!.subject, ...h.alerts[0]!.lines].join("\n");
      expect(text).toContain("(5 attempts): HTTP 401 (http_4xx)");
      expect(text).toContain("webhook secret does not match");
      for (const secret of [
        ORG,
        sub.id,
        makeEvent().id,
        ...h.deliveries.keys(),
        "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc",
        "test-secret",
        "api.synapse.example",
      ])
        expect(text).not.toContain(secret);

      await poll(h, 48);
      expect(h.alerts.map((alert) => alert.key)).toEqual([
        `deletion-delivery-failing:${ORG}`,
        `deletion-delivery-dlq:${ORG}`,
      ]);
    }
  });

  it("does not email early when it recovers sooner, or for any other event", async () => {
    const recovers = makeHarness([503, 503, 503, 503, 200]);
    const other = makeHarness(Array(200).fill(503));
    for (const [h, type] of [
      [recovers, "gatekeeper.user.deleted"],
      [other, "gatekeeper.user.updated"],
    ] as const) {
      const sub = makeSubscription(policy);
      h.subscriptions.set(sub.id, sub);
      await deliverToSubscriptions(makeEvent({ type }), [sub], h.deps);
      await poll(h, 2);
      expect(h.alerts).toHaveLength(0);
    }
  });

  it("does not email early under a policy that gives up sooner", async () => {
    const h = makeHarness(Array(200).fill(503));
    const sub = makeSubscription({
      maxRetries: 5,
      initialBackoffMs: 1_000,
      backoffMultiplier: 2,
    });
    h.subscriptions.set(sub.id, sub);
    await deliverToSubscriptions(makeEvent(), [sub], h.deps);
    await poll(h, 2);
    expect(h.alerts.map((alert) => alert.key)).toEqual([
      `deletion-delivery-dlq:${ORG}`,
    ]);
  });

  it("alerts under one key for every receiver, with no id or payload", async () => {
    const h = makeHarness([500, 500]);
    const subs = ["user", "organization"].map((kind) =>
      makeSubscription({
        id: `${kind}-subscription-id`,
        name: `synapse-idp-${kind}-deleted`,
        maxRetries: 0,
      }),
    );
    for (const sub of subs) h.subscriptions.set(sub.id, sub);
    const events = [
      makeEvent(),
      makeEvent({
        id: "event-organization",
        type: "gatekeeper.organization.deleted",
        data: { organizationId: "deleted-workspace-id" },
      }),
    ];
    for (const [i, sub] of subs.entries())
      await deliverToSubscriptions(events[i]!, [sub], h.deps);

    expect(h.alerts.map((alert) => alert.key)).toEqual([
      `deletion-delivery-dlq:${ORG}`,
      `deletion-delivery-dlq:${ORG}`,
    ]);
    expect(h.alerts[0]?.subject).toBe(
      "Vortex gave up delivering a deletion to synapse-idp-user-deleted",
    );
    const text = h.alerts
      .flatMap((alert) => [alert.subject, ...alert.lines])
      .join("\n");
    expect(text).toContain("after 1 attempt: HTTP 500 (http_5xx)");
    for (const secret of [
      ORG,
      ...subs.map((sub) => sub.id),
      ...events.map((event) => event.id),
      ...h.deliveries.keys(),
      "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc",
      "deleted-workspace-id",
      "test-secret",
      "api.synapse.example",
    ])
      expect(text).not.toContain(secret);
  });
});

describe("classifyError", () => {
  it("classifies timeouts and network errors without echoing messages", () => {
    const timeout = new DOMException("The operation timed out", "TimeoutError");
    expect(classifyError(timeout).errorClass).toBe("timeout");

    const net = Object.assign(
      new TypeError("fetch failed https://x.test/?token=SECRET"),
      { code: "ECONNREFUSED" },
    );
    const classified = classifyError(net);
    expect(classified.errorClass).toBe("network");
    expect(classified.error).toBe("TypeError: ECONNREFUSED");
    expect(classified.error).not.toContain("SECRET");
  });
});

describe("buildPayloadBody", () => {
  it("builds an envelope with the event id", async () => {
    const body = await buildPayloadBody(toEventSnapshot(makeEvent()), {
      payloadMode: "envelope",
      transform: null,
    });
    expect(JSON.parse(body)).toMatchObject({
      id: "811cec68-8d78-4d3c-a690-d6573640f3ba",
      type: "gatekeeper.user.deleted",
    });
  });
});
