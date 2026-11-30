import { describe, expect, it } from "bun:test";

import {
  CLAIM_TTL_SECONDS,
  DEDUP_TTL_SECONDS,
  claimEvent,
  dedupCacheKey,
  runClaimed,
} from "../dedup";
import { makeFakeRedis } from "./fakeRedis";

import type { DedupCache } from "../dedup";

const KEY = dedupCacheKey("org1", "idem-1");

describe("claimEvent", () => {
  it("claims a new event with a short-lived processing marker", async () => {
    const redis = makeFakeRedis();
    const claim = await claimEvent(redis.cache, "org1", "idem-1");

    expect(claim).not.toBeNull();
    expect(redis.get(KEY)).toStartWith("processing:");
    expect(redis.setCalls).toEqual([
      expect.objectContaining({ key: KEY, ttl: CLAIM_TTL_SECONDS }),
    ]);
  });

  it("skips an event another worker is processing right now", async () => {
    const redis = makeFakeRedis();
    expect(await claimEvent(redis.cache, "org1", "idem-1")).not.toBeNull();
    expect(await claimEvent(redis.cache, "org1", "idem-1")).toBeNull();
  });

  it("completing marks the event done for the dedup window", async () => {
    const redis = makeFakeRedis();
    const claim = await claimEvent(redis.cache, "org1", "idem-1");
    await claim?.complete();

    expect(redis.get(KEY)).toBe("done");
    expect(redis.setCalls.at(-1)).toEqual({
      key: KEY,
      value: "done",
      ttl: DEDUP_TTL_SECONDS,
    });
    expect(await claimEvent(redis.cache, "org1", "idem-1")).toBeNull();
  });

  it("releasing lets a retry claim the event again", async () => {
    const redis = makeFakeRedis();
    const claim = await claimEvent(redis.cache, "org1", "idem-1");
    await claim?.release();

    expect(redis.keys()).toEqual([]);
    expect(await claimEvent(redis.cache, "org1", "idem-1")).not.toBeNull();
  });

  it("a crashed worker's claim lapses so a retry is processed", async () => {
    const redis = makeFakeRedis();
    await claimEvent(redis.cache, "org1", "idem-1");
    redis.advance(CLAIM_TTL_SECONDS * 1000);

    expect(await claimEvent(redis.cache, "org1", "idem-1")).not.toBeNull();
  });

  it("a stale worker never overwrites or deletes another worker's claim", async () => {
    const redis = makeFakeRedis();
    const staleComplete = await claimEvent(redis.cache, "org1", "idem-1");
    redis.advance(CLAIM_TTL_SECONDS * 1000);
    const staleRelease = await claimEvent(redis.cache, "org1", "idem-1");
    redis.advance(CLAIM_TTL_SECONDS * 1000);
    await claimEvent(redis.cache, "org1", "idem-1");
    const freshToken = redis.get(KEY);

    await staleComplete?.complete();
    await staleRelease?.release();
    expect(redis.get(KEY)).toBe(freshToken);
  });

  it("settles a claim at most once", async () => {
    const redis = makeFakeRedis();
    const claim = await claimEvent(redis.cache, "org1", "idem-1");
    await claim?.release();
    await claim?.complete();

    expect(redis.get(KEY)).toBeNull();
  });

  it("scopes dedup by organization", async () => {
    const redis = makeFakeRedis();
    expect(await claimEvent(redis.cache, "org-A", "idem-1")).not.toBeNull();
    expect(await claimEvent(redis.cache, "org-B", "idem-1")).not.toBeNull();
    expect(await claimEvent(redis.cache, "org-A", "idem-1")).toBeNull();
  });

  it("fails open without a cache, without a key, or when the cache errors", async () => {
    const redis = makeFakeRedis();
    expect(await claimEvent(null, "org1", "idem-1")).not.toBeNull();
    expect(await claimEvent(redis.cache, "org1", undefined)).not.toBeNull();

    redis.failNextSet(new Error("READONLY"));
    expect(await claimEvent(redis.cache, "org1", "idem-1")).not.toBeNull();
    expect(redis.keys()).toEqual([]);
  });

  it("swallows cache errors while settling (the claim still lapses)", async () => {
    const cache = {
      set: async () => "OK",
      eval: async () => {
        throw new Error("connection reset");
      },
    } as unknown as DedupCache;
    const claim = await claimEvent(cache, "org1", "idem-1");

    await expect(claim?.complete()).resolves.toBeUndefined();
  });
});

describe("runClaimed", () => {
  const OPTS = { timeoutMs: 1_000, label: "route:test" };

  const claimFor = async (redis: ReturnType<typeof makeFakeRedis>) => {
    const claim = await claimEvent(redis.cache, "org1", "idem-1");
    if (!claim) throw new Error("expected a claim");
    return claim;
  };

  /** A promise the test settles by hand */
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  it("marks the event done once the work succeeds", async () => {
    const redis = makeFakeRedis();
    const claim = await claimFor(redis);

    expect(await runClaimed(claim, async () => 42, OPTS)).toBe(42);
    expect(redis.get(KEY)).toBe("done");
  });

  it("releases the claim before rethrowing when the work fails", async () => {
    const redis = makeFakeRedis();
    const claim = await claimFor(redis);

    await expect(
      runClaimed(
        claim,
        async () => {
          throw new Error("lookup failed");
        },
        OPTS,
      ),
    ).rejects.toThrow("lookup failed");
    expect(redis.get(KEY)).toBeNull();
  });

  it("a timeout keeps the claim while the work runs, then marks it done on a late success", async () => {
    const redis = makeFakeRedis();
    const claim = await claimFor(redis);
    const work = deferred<void>();

    await expect(
      runClaimed(claim, () => work.promise, { ...OPTS, timeoutMs: 10 }),
    ).rejects.toThrow("timed out after 10ms");

    // Still claimed, so a retry or the other replica cannot route it again
    expect(redis.get(KEY)).toStartWith("processing:");
    expect(await claimEvent(redis.cache, "org1", "idem-1")).toBeNull();

    work.resolve();
    await Bun.sleep(0);
    expect(redis.get(KEY)).toBe("done");
  });

  it("a timeout keeps the claim, then releases it on a late failure", async () => {
    const redis = makeFakeRedis();
    const claim = await claimFor(redis);
    const work = deferred<void>();

    await expect(
      runClaimed(claim, () => work.promise, { ...OPTS, timeoutMs: 10 }),
    ).rejects.toThrow("timed out after 10ms");
    expect(redis.get(KEY)).toStartWith("processing:");

    work.reject(new Error("db down"));
    await Bun.sleep(0);
    expect(redis.get(KEY)).toBeNull();
    expect(await claimEvent(redis.cache, "org1", "idem-1")).not.toBeNull();
  });

  it("refreshes the claim while the work runs, so a long run is not reclaimed", async () => {
    const redis = makeFakeRedis();
    const claim = await claimFor(redis);
    const work = deferred<void>();

    const run = runClaimed(claim, () => work.promise, {
      ...OPTS,
      timeoutMs: 5_000,
      refreshMs: 5,
    });
    // Two thirds of a TTL, a refresh, then past the original expiry
    redis.advance((CLAIM_TTL_SECONDS * 1000 * 2) / 3);
    await Bun.sleep(30);
    expect(redis.refreshes()).toBeGreaterThan(0);
    redis.advance((CLAIM_TTL_SECONDS * 1000 * 2) / 3);
    expect(await claimEvent(redis.cache, "org1", "idem-1")).toBeNull();

    work.resolve();
    await run;
    const refreshes = redis.refreshes();
    await Bun.sleep(20);
    expect(redis.refreshes()).toBe(refreshes);
  });

  it("stops refreshing a run held past the maximum hold, so the claim lapses", async () => {
    const redis = makeFakeRedis();
    const claim = await claimFor(redis);
    const work = deferred<void>();

    const run = runClaimed(claim, () => work.promise, {
      ...OPTS,
      timeoutMs: 5_000,
      refreshMs: 5,
      maxHoldMs: 0,
    });
    await Bun.sleep(30);
    expect(redis.refreshes()).toBe(0);

    work.resolve();
    await run;
  });
});
