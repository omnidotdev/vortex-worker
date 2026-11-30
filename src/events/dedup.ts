/**
 * Event deduplication claims.
 *
 * An event is claimed with a short-lived "processing" marker before routing
 * and only marked "done" for the full dedup window once routing has durably
 * recorded its work (subscription deliveries, workflow runs). The claim is
 * refreshed while routing runs, so a slow run is never reclaimed. If routing
 * fails the claim is released, so the consumer's own retry processes the
 * event again instead of being answered as a duplicate. While a claim is
 * held, a concurrent delivery of the same event (the other replica) is
 * skipped, so two replicas never both route it.
 *
 * Routing that exceeds its deadline is reported as failed (the consumer
 * dead-letters it) but keeps its claim until the work actually settles, so
 * nothing can route the event a second time while the first run is live.
 */

import logger from "lib/logger";
import { TimeoutError, withTimeout } from "./withTimeout";

import type { Redis } from "iovalkey";

/** How long a processed event is remembered (24 hours) */
export const DEDUP_TTL_SECONDS = 86_400;

/**
 * How long an in-flight claim lives without a refresh. Short, so a worker
 * crash between claim and completion only blocks a retry briefly
 */
export const CLAIM_TTL_SECONDS = 60;

/** How often a live run refreshes its claim (well inside the TTL) */
export const CLAIM_REFRESH_MS = 20_000;

/**
 * Longest a single run keeps refreshing its claim. A run wedged past this
 * lets the claim lapse so the event can be processed again
 */
export const MAX_CLAIM_HOLD_MS = 10 * 60 * 1000;

const DONE_VALUE = "done";

/** Mark the key done only if it still holds this worker's claim token */
const COMPLETE_SCRIPT = `if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
end
return false`;

/** Extend the key's TTL only if it still holds this worker's claim token */
const REFRESH_SCRIPT = `if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], ARGV[2])
end
return 0`;

/** Delete the key only if it still holds this worker's claim token */
const RELEASE_SCRIPT = `if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0`;

/** The cache operations dedup needs, narrow so tests can fake them */
export type DedupCache = Pick<Redis, "set" | "eval">;

/** A held claim on one event */
export type EventClaim = {
  /** Extend the in-flight claim for another TTL */
  refresh: () => Promise<void>;
  /** Remember the event as processed for the dedup window */
  complete: () => Promise<void>;
  /** Drop the claim so a retry or another replica processes the event */
  release: () => Promise<void>;
};

/** Claim used when dedup is unavailable (no cache, no key, cache error) */
const UNTRACKED_CLAIM: EventClaim = {
  refresh: async () => {},
  complete: async () => {},
  release: async () => {},
};

export const dedupCacheKey = (organizationId: string, dedupKey: string) =>
  `dedup:${organizationId}:${dedupKey}`;

/**
 * Claim an event for processing.
 *
 * Callers pass the event's `idempotencyKey` (falling back to the unique event
 * `id`), NOT its `correlationId`: `correlationId` is intentionally SHARED
 * across related events for tracing, so keying dedup on it would drop every
 * related event after the first.
 *
 * Returns `null` when the event is a duplicate (already processed, or being
 * processed by another worker right now). Otherwise returns a claim the
 * caller must settle with `complete` or `release`. Fails open (an untracked
 * claim) when the cache is unavailable or there is no dedup key
 */
export const claimEvent = async (
  cache: DedupCache | null,
  organizationId: string,
  dedupKey: string | undefined,
): Promise<EventClaim | null> => {
  if (!cache || !dedupKey) return UNTRACKED_CLAIM;

  const key = dedupCacheKey(organizationId, dedupKey);
  const token = `processing:${crypto.randomUUID()}`;

  try {
    // SET NX: "OK" on first write, null if the key already exists
    const result = await cache.set(key, token, "EX", CLAIM_TTL_SECONDS, "NX");
    if (result === null) return null;
  } catch (err) {
    logger.warn("Dedup check failed, proceeding without deduplication", {
      organizationId,
      dedupKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return UNTRACKED_CLAIM;
  }

  let settled = false;

  return {
    refresh: async () => {
      if (settled) return;
      try {
        await cache.eval(REFRESH_SCRIPT, 1, key, token, CLAIM_TTL_SECONDS);
      } catch (err) {
        logger.warn("Failed to refresh dedup claim", {
          organizationId,
          dedupKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    complete: async () => {
      if (settled) return;
      settled = true;
      try {
        const result = await cache.eval(
          COMPLETE_SCRIPT,
          1,
          key,
          token,
          DONE_VALUE,
          DEDUP_TTL_SECONDS,
        );
        if (result === null) {
          // The claim lapsed (run held it past MAX_CLAIM_HOLD_MS, or the key
          // was evicted), so the event is not remembered and may run again
          logger.error("Dedup claim lost before completion", {
            organizationId,
            dedupKey,
          });
        }
      } catch (err) {
        // The event was routed but is not remembered, so a redelivery within
        // the claim TTL is skipped and a later one is routed again
        logger.error("Failed to mark event processed", {
          organizationId,
          dedupKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    release: async () => {
      if (settled) return;
      settled = true;
      try {
        await cache.eval(RELEASE_SCRIPT, 1, key, token);
      } catch (err) {
        // The claim still lapses after CLAIM_TTL_SECONDS
        logger.warn("Failed to release dedup claim", {
          organizationId,
          dedupKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
};

type RunClaimedOptions = {
  /** Deadline after which the run is reported as failed */
  timeoutMs: number;
  /** Label for the timeout error */
  label: string;
  refreshMs?: number;
  maxHoldMs?: number;
};

/**
 * Run `work` under a claim: complete it once the work succeeds, release it
 * once the work fails, and refresh it while the work runs.
 *
 * Rejects when `work` fails (claim already released, so a retry gets
 * through) or exceeds `timeoutMs`. A timed-out run keeps its claim and still
 * settles it when the work finishes: a late success marks the event done and
 * a late failure releases it, so a live run is never routed a second time
 */
export const runClaimed = async <T>(
  claim: EventClaim,
  work: () => Promise<T>,
  {
    timeoutMs,
    label,
    refreshMs = CLAIM_REFRESH_MS,
    maxHoldMs = MAX_CLAIM_HOLD_MS,
  }: RunClaimedOptions,
): Promise<T> => {
  const startedAt = Date.now();
  let timedOut = false;

  const refresher = setInterval(() => {
    if (Date.now() - startedAt >= maxHoldMs) {
      clearInterval(refresher);
      return;
    }
    void claim.refresh();
  }, refreshMs);
  refresher.unref?.();

  const settled = (async () => {
    try {
      const result = await work();
      await claim.complete();
      return result;
    } catch (err) {
      await claim.release();
      if (timedOut) {
        logger.error("Event routing failed after its deadline", {
          label,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    } finally {
      clearInterval(refresher);
    }
  })();

  try {
    return await withTimeout(settled, timeoutMs, label);
  } catch (err) {
    // Only this deadline leaves the work running; any other error means the
    // work already settled (and released the claim)
    if (!(err instanceof TimeoutError) || err.label !== label) throw err;
    timedOut = true;
    // `settled` still completes or releases the claim when the work ends;
    // its eventual rejection is already logged above
    settled.catch(() => {});
    throw err;
  }
};
