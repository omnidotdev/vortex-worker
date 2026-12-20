/**
 * Each organization keeps its pending collects under its own key per
 * correlation value, apart from the active key path index. Another
 * organization's registration on the same value therefore cannot shorten this
 * organization's wait, and no correlation value can address the index.
 *
 * Needs Valkey at `CACHE_URL`; skipped without one
 */

import { afterAll, describe, expect, it } from "bun:test";

import Redis from "iovalkey";

import { collectKey, registerCollect } from "../dsl/collect-state";

import type { PendingCollect } from "../dsl/collect-state";

const HOUR_SECONDS = 60 * 60;

const pending = (overrides: Partial<PendingCollect>): PendingCollect => ({
  workflowRunId: `run-${crypto.randomUUID()}`,
  organizationId: "org-a",
  stepId: "collect",
  events: [{ name: "paid", sourcePattern: "*", typePattern: "order.paid" }],
  mode: "all",
  correlationKey: "orderId",
  correlationValue: "1001",
  receivedEvents: {},
  timeout: Date.now() + HOUR_SECONDS * 1000,
  ...overrides,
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

describe("collect key layout", () => {
  it("keys each organization's collects apart, and encodes both parts", () => {
    expect(collectKey("org-a", "1001")).not.toBe(collectKey("org-b", "1001"));
    // A separator inside either part cannot fold one key into another
    expect(collectKey("org-a:x", "1")).not.toBe(collectKey("org-a", "x:1"));
  });
});

describe.skipIf(!valkey)("collect key isolation across organizations", () => {
  it("another organization's short collect does not shorten this one's lifetime", async () => {
    const value = `o-${crypto.randomUUID()}`;

    // Org A waits an hour on order `value`
    await registerCollect(pending({ correlationValue: value }), valkey);

    // Org B registers a 1 second collect on the same order id
    await registerCollect(
      pending({
        organizationId: "org-b",
        correlationValue: value,
        timeout: Date.now() + 1_000,
      }),
      valkey,
    );

    expect(await valkey?.ttl(collectKey("org-a", value))).toBeGreaterThan(
      HOUR_SECONDS - 10,
    );
    // Org A's key holds only org A's collect
    const stored = JSON.parse(
      (await valkey?.get(collectKey("org-a", value))) ?? "[]",
    ) as PendingCollect[];
    expect(stored.map((c) => c.organizationId)).toEqual(["org-a"]);
  });

  it("a shorter collect of the same organization does not shorten a longer one", async () => {
    const value = `o-${crypto.randomUUID()}`;

    await registerCollect(pending({ correlationValue: value }), valkey);
    await registerCollect(
      pending({ correlationValue: value, timeout: Date.now() + 1_000 }),
      valkey,
    );

    expect(await valkey?.ttl(collectKey("org-a", value))).toBeGreaterThan(
      HOUR_SECONDS - 10,
    );
  });

  it("a correlation value cannot address the active key index", async () => {
    await valkey?.del("vortex:collect-index:key-paths", "vortex:collect:_keys");

    // A tenant picks a correlation value shaped like the index
    for (const value of ["_keys", "../collect-index:key-paths", ""]) {
      await registerCollect(
        pending({ organizationId: "org-b", correlationValue: value }),
        valkey,
      );
    }

    // Every other organization's collect still registers
    await expect(
      registerCollect(
        pending({ correlationValue: `o-${crypto.randomUUID()}` }),
        valkey,
      ),
    ).resolves.toBeUndefined();
    expect(await valkey?.type("vortex:collect-index:key-paths")).toBe("set");
  });
});
