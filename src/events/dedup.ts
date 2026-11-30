/**
 * Event deduplication claims.
 *
 * An event is claimed with a short-lived "processing" marker before routing
 * and only marked "done" for the full dedup window once routing has durably
 * recorded its work (subscription deliveries, workflow runs). If routing
 * fails or times out the claim is released, so a retry (DLQ replay, or the
 * other worker replica polling the same offset) processes the event again
 * instead of being answered as a duplicate. While a claim is held, a
 * concurrent delivery of the same event (the other replica) is skipped, so two
 * replicas never both route it.
 */

import logger from "lib/logger";
import { withTimeout } from "./withTimeout";

import type { Redis } from "iovalkey";

/** How long a processed event is remembered (24 hours) */
export const DEDUP_TTL_SECONDS = 86_400;

/**
 * How long an in-flight claim lives. Longer than a routing run (bounded by
 * the route timeout), so a live claim never lapses mid-run, but short enough
 * that a worker crash between claim and completion only blocks a retry
 * briefly
 */
export const CLAIM_TTL_SECONDS = 60;

const DONE_VALUE = "done";

/** Mark the key done only if it still holds this worker's claim token */
const COMPLETE_SCRIPT = `if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
end
return false`;

/** Delete the key only if it still holds this worker's claim token */
const RELEASE_SCRIPT = `if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0`;

/** The cache operations dedup needs, narrow so tests can fake them */
export type DedupCache = Pick<Redis, "set" | "eval">;

/** A held claim on one event */
export type EventClaim = {
  /** Remember the event as processed for the dedup window */
  complete: () => Promise<void>;
  /** Drop the claim so a retry or another replica processes the event */
  release: () => Promise<void>;
};

/** Claim used when dedup is unavailable (no cache, no key, cache error) */
const UNTRACKED_CLAIM: EventClaim = {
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
          // The claim lapsed or was released (route timeout), so the event is
          // not remembered and a retry may process it again
          logger.warn("Dedup claim lost before completion", {
            organizationId,
            dedupKey,
          });
        }
      } catch (err) {
        logger.warn("Failed to mark event processed", {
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

/**
 * Run `work` under a claim: complete it on success; release it and rethrow
 * on failure or when `work` exceeds `timeoutMs`, so the caller surfaces the
 * failure (the consumer dead-letters it) and a retry is not dropped.
 *
 * A timed-out `work` keeps running in the background; its late completion
 * cannot mark the event done because the claim is already released
 */
export const runClaimed = async <T>(
  claim: EventClaim,
  work: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> => {
  let result: T;

  try {
    result = await withTimeout(work(), timeoutMs, label);
  } catch (err) {
    await claim.release();
    throw err;
  }

  await claim.complete();
  return result;
};
