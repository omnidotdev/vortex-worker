/**
 * Manage pending collect step state in Valkey.
 *
 * Key patterns:
 * - `vortex:collect:{organizationId}:{correlationValue}`: JSON array of one
 *   organization's pending collects (both parts URI-encoded, so neither can
 *   contain the separator)
 * - `vortex:collect-index:key-paths`: SET of active correlation key paths,
 *   outside the namespace any correlation value can reach
 * - `vortex:collect-index:deadlines`: ZSET of pending collects scored by
 *   their deadline, so a timeout fires even when no later event arrives, and
 *   of resumes to send again after their dispatch failed
 *
 * Each organization has its own key per value, so another organization's
 * registration can never change this one's list or its lifetime
 *
 * When a workflow reaches a collect step, it registers its expected
 * events here and pauses. When incoming events arrive, the router
 * calls `matchEvent` to check if any pending collects are satisfied.
 */

import { cacheClient } from "lib/cache/client";
import { ConfigError, ValidationError } from "lib/errors";
import logger from "lib/logger";

import type { Redis } from "iovalkey";
import type { OmniEvent } from "../events/types";

export type PendingCollect = {
  workflowRunId: string;
  /**
   * Organization of the waiting run. Only that organization's events may fill
   * or time out this collect; one without it (registered before this field
   * existed) is never matched and expires with its key
   */
  organizationId?: string;
  stepId: string;
  events: Array<{
    name: string;
    sourcePattern: string;
    typePattern: string;
  }>;
  mode: "all" | "any" | "n_of_m";
  minRequired?: number;
  correlationKey: string;
  correlationValue: string;
  receivedEvents: Record<
    string,
    {
      id: string;
      type: string;
      source: string;
      data: Record<string, unknown>;
      timestamp: string;
    }
  >;
  /** Absolute timestamp (ms) when this collect expires */
  timeout: number;
};

export type CompletedCollect = {
  workflowRunId: string;
  stepId: string;
  correlationValue: string;
  receivedEvents: PendingCollect["receivedEvents"];
};

export type TimedOutCollect = {
  workflowRunId: string;
  stepId: string;
  correlationValue: string;
};

/** The cache commands collect state uses, injectable for tests */
type CollectCache = Pick<Redis, "eval" | "sadd" | "smembers">;

/** Key for the SET of active correlation key paths */
const ACTIVE_KEYS_KEY = "vortex:collect-index:key-paths";

/**
 * Build the cache key for one organization's collects on a correlation value.
 *
 * Throws a `URIError` when either part holds a lone surrogate, which
 * `encodeURIComponent` cannot encode
 */
export function collectKey(
  organizationId: string,
  correlationValue: string,
): string {
  return `vortex:collect:${encodeURIComponent(organizationId)}:${encodeURIComponent(correlationValue)}`;
}

/**
 * Extract a nested value from an object by dot-separated path
 */
function getByPath(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".");
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}

/**
 * Check that some event could complete a pending collect, and return its
 * cache key. Throws a `ValidationError` when none could, so the step fails
 * instead of leaving its run waiting forever
 */
export function assertRegistrable(pending: PendingCollect): string {
  if (!pending.organizationId) {
    throw new ValidationError(
      "Collect step has no organization, so no event can complete it",
      { workflowRunId: pending.workflowRunId, stepId: pending.stepId },
    );
  }

  try {
    return collectKey(pending.organizationId, pending.correlationValue);
  } catch {
    throw new ValidationError(
      "Collect step correlation value is not valid text",
      {
        workflowRunId: pending.workflowRunId,
        stepId: pending.stepId,
        correlationKey: pending.correlationKey,
      },
    );
  }
}

/**
 * Register a pending collect (called when workflow reaches a collect step).
 *
 * Adds the correlation key path to the active keys index so
 * `matchEvent` can do direct lookups instead of scanning.
 */
export async function registerCollect(
  pending: PendingCollect,
  cache: CollectCache | null = cacheClient,
): Promise<void> {
  const key = assertRegistrable(pending);

  if (!cache) {
    logger.warn("Cache not available, collect step cannot register");
    return;
  }

  // Atomically add to the pending list (avoids duplicate registrations)
  const script = `
    local key = KEYS[1]
    local raw = redis.call('GET', key)
    local list = {}
    if raw then
      list = cjson.decode(raw)
    end

    -- Remove existing entry for same workflow run + step
    local filtered = {}
    for _, item in ipairs(list) do
      if not (item.workflowRunId == ARGV[2] and item.stepId == ARGV[3]) then
        table.insert(filtered, item)
      end
    end

    -- Add the new pending collect
    local pending = cjson.decode(ARGV[1])
    table.insert(filtered, pending)

    -- Keep the key until the latest collect in it times out, so a shorter
    -- collect never cuts a longer one's wait short
    local nowMs = tonumber(ARGV[4])
    local maxTimeout = 0
    for _, c in ipairs(filtered) do
      if c.timeout > maxTimeout then maxTimeout = c.timeout end
    end
    local ttl = math.max(math.ceil((maxTimeout - nowMs) / 1000), 60)
    redis.call('SETEX', key, ttl, cjson.encode(filtered))

    return 1
  `;

  await cache.eval(
    script,
    1,
    key,
    JSON.stringify(pending),
    pending.workflowRunId,
    pending.stepId,
    String(Date.now()),
  );

  // Track the correlation key path for efficient lookups
  await cache.sadd(ACTIVE_KEYS_KEY, pending.correlationKey);

  logger.info("Registered pending collect", {
    workflowRunId: pending.workflowRunId,
    stepId: pending.stepId,
    correlationValue: pending.correlationValue,
    correlationKey: pending.correlationKey,
    expectedEvents: pending.events.length,
    mode: pending.mode,
  });
}

/**
 * Lua script that atomically matches an event against pending collects.
 *
 * Prevents race conditions from concurrent event delivery by doing
 * the read-match-update cycle in a single atomic operation.
 *
 * Returns JSON: { completed: [...], timedOut: [...] }
 */
const MATCH_EVENT_SCRIPT = `
  local key = KEYS[1]
  local raw = redis.call('GET', key)
  if not raw then
    return cjson.encode({ completed = {}, timedOut = {} })
  end

  local list = cjson.decode(raw)
  local eventSource = ARGV[1]
  local eventType = ARGV[2]
  local eventId = ARGV[3]
  local eventData = ARGV[4]
  local eventTimestamp = ARGV[5]
  local nowMs = tonumber(ARGV[6])
  local correlationValue = ARGV[7]
  local organizationId = ARGV[8]

  local completed = {}
  local timedOut = {}
  local remaining = {}
  local mutated = false

  for _, pending in ipairs(list) do
    -- Check correlation value and organization: another organization's event
    -- never fills or times out this collect, even with the same value
    if pending.correlationValue ~= correlationValue or
       pending.organizationId ~= organizationId then
      table.insert(remaining, pending)
    -- Check timeout
    elseif nowMs > pending.timeout then
      mutated = true
      table.insert(timedOut, {
        workflowRunId = pending.workflowRunId,
        stepId = pending.stepId,
        correlationValue = pending.correlationValue,
      })
    else
      -- Try matching against expected event patterns
      local matched = false
      for _, expected in ipairs(pending.events) do
        if pending.receivedEvents[expected.name] == nil then
          -- Inline glob match (Lua pattern: convert * to .*)
          local function globMatch(pattern, value)
            if pattern == "*" then return true end
            local escaped = pattern:gsub("([%.%+%?%^%$%(%)%[%]%%])", "%%%1")
            local regex = "^" .. escaped:gsub("%*", ".*") .. "$"
            return value:match(regex) ~= nil
          end

          if globMatch(expected.sourcePattern, eventSource) and
             globMatch(expected.typePattern, eventType) then
            pending.receivedEvents[expected.name] = {
              id = eventId,
              type = eventType,
              source = eventSource,
              data = cjson.decode(eventData),
              timestamp = eventTimestamp,
            }
            matched = true
            mutated = true
            break
          end
        end
      end

      -- Check completion
      local receivedCount = 0
      for _ in pairs(pending.receivedEvents) do
        receivedCount = receivedCount + 1
      end

      local isComplete = false
      if pending.mode == "all" then
        isComplete = receivedCount >= #pending.events
      elseif pending.mode == "any" then
        isComplete = receivedCount >= 1
      elseif pending.mode == "n_of_m" then
        isComplete = receivedCount >= (pending.minRequired or 1)
      end

      if matched and isComplete then
        mutated = true
        table.insert(completed, {
          workflowRunId = pending.workflowRunId,
          stepId = pending.stepId,
          correlationValue = pending.correlationValue,
          receivedEvents = pending.receivedEvents,
        })
      else
        table.insert(remaining, pending)
      end
    end
  end

  if mutated then
    if #remaining == 0 then
      redis.call('DEL', key)
    else
      local maxTimeout = 0
      for _, c in ipairs(remaining) do
        if c.timeout > maxTimeout then maxTimeout = c.timeout end
      end
      local ttl = math.max(math.ceil((maxTimeout - nowMs) / 1000), 60)
      redis.call('SETEX', key, ttl, cjson.encode(remaining))
    end
  end

  return cjson.encode({ completed = completed, timedOut = timedOut })
`;

type MatchEventResult = {
  completed: CompletedCollect[];
  timedOut: TimedOutCollect[];
};

/**
 * Check if an incoming event matches any pending collects.
 *
 * Uses direct key lookup via the active correlation keys index
 * instead of scanning all keys. Each match is processed atomically
 * via a Lua script to prevent race conditions.
 */
export async function matchEvent(
  event: OmniEvent,
  cache: CollectCache | null = cacheClient,
): Promise<MatchEventResult> {
  if (!cache || !event.organizationId) return { completed: [], timedOut: [] };

  const allCompleted: CompletedCollect[] = [];
  const allTimedOut: TimedOutCollect[] = [];

  // Get all active correlation key paths (e.g., "organizationId", "userId")
  const activeKeyPaths = await cache.smembers(ACTIVE_KEYS_KEY);

  if (activeKeyPaths.length === 0) return { completed: [], timedOut: [] };

  // For each key path, extract the value from the event and do a direct lookup
  const checked = new Set<string>();

  for (const keyPath of activeKeyPaths) {
    const value = getByPath(event.data, keyPath);
    if (value === undefined || value === null) continue;

    const correlationValue = String(value);

    try {
      // A value no collect could be keyed on (a lone surrogate) matches
      // nothing, and must not stop the other key paths from being checked
      const key = collectKey(event.organizationId, correlationValue);

      // Avoid checking the same key twice (different paths, same value)
      if (checked.has(key)) continue;
      checked.add(key);

      const resultJson = (await cache.eval(
        MATCH_EVENT_SCRIPT,
        1,
        key,
        event.source,
        event.type,
        event.id,
        JSON.stringify(event.data),
        event.timestamp,
        String(Date.now()),
        correlationValue,
        event.organizationId,
      )) as string;

      const parsed = JSON.parse(resultJson) as Partial<MatchEventResult>;
      // Lua's cjson encodes an empty table as `{}`, not `[]`
      const result: MatchEventResult = {
        completed: Array.isArray(parsed.completed) ? parsed.completed : [],
        timedOut: Array.isArray(parsed.timedOut) ? parsed.timedOut : [],
      };

      for (const c of result.completed) {
        logger.info("Collect step completed", {
          workflowRunId: c.workflowRunId,
          stepId: c.stepId,
          correlationValue: c.correlationValue,
          receivedEvents: Object.keys(c.receivedEvents),
        });
        allCompleted.push(c);
      }

      for (const t of result.timedOut) {
        logger.info("Collect step timed out", {
          workflowRunId: t.workflowRunId,
          stepId: t.stepId,
          correlationValue: t.correlationValue,
        });
        allTimedOut.push(t);
      }
    } catch (err) {
      logger.warn("Failed to match event against collect key", {
        keyPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { completed: allCompleted, timedOut: allTimedOut };
}

/**
 * Remove a pending collect (on completion or timeout)
 */
export async function removeCollect(
  organizationId: string,
  correlationValue: string,
  workflowRunId: string,
  stepId: string,
): Promise<void> {
  if (!cacheClient) return;

  const key = collectKey(organizationId, correlationValue);

  const script = `
    local key = KEYS[1]
    local raw = redis.call('GET', key)
    if not raw then return 0 end

    local list = cjson.decode(raw)
    local filtered = {}
    for _, item in ipairs(list) do
      if not (item.workflowRunId == ARGV[1] and item.stepId == ARGV[2]) then
        table.insert(filtered, item)
      end
    end

    if #filtered == 0 then
      redis.call('DEL', key)
    else
      local maxTimeout = 0
      for _, c in ipairs(filtered) do
        if c.timeout > maxTimeout then maxTimeout = c.timeout end
      end
      local nowMs = tonumber(ARGV[3])
      local ttl = math.max(math.ceil((maxTimeout - nowMs) / 1000), 60)
      redis.call('SETEX', key, ttl, cjson.encode(filtered))
    end

    return 1
  `;

  await cacheClient.eval(
    script,
    1,
    key,
    workflowRunId,
    stepId,
    String(Date.now()),
  );
}

/**
 * An entry in the collect sweep list: a pending collect's deadline, or a
 * resume to send again after its dispatch failed
 */
export type CollectDeadline = {
  workflowRunId: string;
  organizationId: string;
  stepId: string;
  /**
   * The pending collect a deadline times out, dropped when it fires so a late
   * event cannot complete it. A retried resume has none
   */
  correlationValue?: string;
  /** How a retried resume finished its collect; a deadline times it out */
  outcome?: "completed" | "timedOut";
  /** Events that completed the collect, kept for a retried completion */
  collectedEvents?: Record<string, unknown>;
};

/** Key for the ZSET of pending collect deadlines and retried resumes */
const DEADLINES_KEY = "vortex:collect-index:deadlines";

/** Retry a failed resume dispatch after this long */
export const RESUME_RETRY_DELAY_MS = 60 * 1_000;

/**
 * The sweep list member for an entry. Fields are written in a fixed order,
 * so the member a deadline was scheduled with can be rebuilt to remove it
 */
const sweepMember = (entry: CollectDeadline): string =>
  JSON.stringify({
    workflowRunId: entry.workflowRunId,
    organizationId: entry.organizationId,
    stepId: entry.stepId,
    ...(entry.correlationValue !== undefined && {
      correlationValue: entry.correlationValue,
    }),
    ...(entry.outcome && { outcome: entry.outcome }),
    ...(entry.collectedEvents && { collectedEvents: entry.collectedEvents }),
  });

/**
 * Track a pending collect's deadline, so the timeout sweeper resumes its run
 * once `at` passes. The pending entry itself expires with its key, so without
 * this a collect whose events never arrive would leave its run waiting forever
 */
export async function scheduleCollectTimeout(
  entry: CollectDeadline,
  at: number,
  cache: Pick<Redis, "zadd"> | null = cacheClient,
): Promise<void> {
  if (!cache) return;

  await cache.zadd(DEADLINES_KEY, at, sweepMember(entry));
}

/**
 * Drop a collect's deadline once the collect completes, so its timeout never
 * fires
 */
export async function removeCollectTimeout(
  entry: Required<
    Pick<
      CollectDeadline,
      "workflowRunId" | "organizationId" | "stepId" | "correlationValue"
    >
  >,
  cache: Pick<Redis, "zrem"> | null = cacheClient,
): Promise<void> {
  if (!cache) return;

  await cache.zrem(
    DEADLINES_KEY,
    sweepMember({
      workflowRunId: entry.workflowRunId,
      organizationId: entry.organizationId,
      stepId: entry.stepId,
      correlationValue: entry.correlationValue,
    }),
  );
}

/**
 * Send a resume again later, after its dispatch or its claim failed. A
 * completion keeps its collected events, so they are never lost to a failed
 * send. Throws without a cache, so the caller can log that the retry is lost
 */
export async function scheduleCollectRetry(
  retry: Required<
    Pick<
      CollectDeadline,
      "workflowRunId" | "organizationId" | "stepId" | "outcome"
    >
  > &
    Pick<CollectDeadline, "collectedEvents">,
  at = Date.now() + RESUME_RETRY_DELAY_MS,
  cache: Pick<Redis, "zadd"> | null = cacheClient,
): Promise<void> {
  if (!cache) {
    throw new ConfigError("Collect retries need the cache", {
      workflowRunId: retry.workflowRunId,
      stepId: retry.stepId,
    });
  }

  await cache.zadd(
    DEADLINES_KEY,
    at,
    sweepMember({
      workflowRunId: retry.workflowRunId,
      organizationId: retry.organizationId,
      stepId: retry.stepId,
      outcome: retry.outcome,
      ...(retry.outcome === "completed" && {
        collectedEvents: retry.collectedEvents ?? {},
      }),
    }),
  );
}

/**
 * Atomically take collect deadlines that have passed, so each is handed to
 * exactly one worker
 */
const CLAIM_DUE_SCRIPT = `
  local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
  for _, member in ipairs(due) do
    redis.call('ZREM', KEYS[1], member)
  end
  return due
`;

/**
 * Take up to `limit` collect deadlines and retries that are due by `now`
 */
export async function claimDueCollectTimeouts(
  now: number,
  limit = 100,
  cache: Pick<Redis, "eval"> | null = cacheClient,
): Promise<CollectDeadline[]> {
  if (!cache) return [];

  const due = (await cache.eval(
    CLAIM_DUE_SCRIPT,
    1,
    DEADLINES_KEY,
    String(now),
    String(limit),
  )) as string[] | null;

  const deadlines: CollectDeadline[] = [];
  for (const member of due ?? []) {
    try {
      deadlines.push(JSON.parse(member) as CollectDeadline);
    } catch {
      logger.warn("Dropping unreadable collect deadline entry");
    }
  }

  return deadlines;
}
