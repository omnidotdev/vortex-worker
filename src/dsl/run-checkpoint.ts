/**
 * Saved state of a run parked on a collect step, kept in Valkey until the
 * collect completes or times out.
 *
 * Key pattern: `vortex:collect-run:{runId}:{stepId}` (both parts URI-encoded).
 * A resume takes the checkpoint with GETDEL, so of any number of resume
 * dispatches for the same wait (a completion racing a timeout, a redelivered
 * event) exactly one gets the state and continues the run
 */

import { cacheClient } from "lib/cache/client";
import { ConfigError } from "lib/errors";

import type { Redis } from "iovalkey";

export type RunCheckpoint = {
  /** Engine workflow id the run started with */
  workflowId: string;
  /** Run id the steps saw, which can differ from the run record's id */
  runId: string;
  organizationId: string;
  /** Collect step the run is parked on */
  stepId: string;
  triggerData: Record<string, unknown>;
  variables: Record<string, unknown>;
  stepResults: Record<string, unknown>;
  /** Steps queued behind the collect step, run after it resumes */
  queue: string[];
  /** Steps already run */
  visited: string[];
};

/** The cache commands checkpoints use, injectable for tests */
export type CheckpointCache = Pick<Redis, "set" | "getdel">;

/** Keep a checkpoint this long past its collect's deadline */
const CHECKPOINT_GRACE_MS = 24 * 60 * 60 * 1000;

const checkpointKey = (runId: string, stepId: string): string =>
  `vortex:collect-run:${encodeURIComponent(runId)}:${encodeURIComponent(stepId)}`;

/**
 * Save the state of a run parked on a collect step. Throws without a cache,
 * since a run that cannot be resumed must fail instead of waiting forever
 */
export async function saveCheckpoint(
  runId: string,
  checkpoint: RunCheckpoint,
  deadline: number,
  cache: CheckpointCache | null = cacheClient,
): Promise<void> {
  if (!cache) {
    throw new ConfigError(
      "Collect steps need the cache, which is not configured",
      { runId, stepId: checkpoint.stepId },
    );
  }

  const ttlMs = Math.max(deadline - Date.now(), 0) + CHECKPOINT_GRACE_MS;

  await cache.set(
    checkpointKey(runId, checkpoint.stepId),
    JSON.stringify(checkpoint),
    "PX",
    ttlMs,
  );
}

/**
 * Take the checkpoint of a run parked on a step. Returns null when there is
 * none: the run was already resumed, never parked there, or the state expired
 */
export async function takeCheckpoint(
  runId: string,
  stepId: string,
  cache: CheckpointCache | null = cacheClient,
): Promise<RunCheckpoint | null> {
  if (!cache) return null;

  const raw = await cache.getdel(checkpointKey(runId, stepId));
  if (!raw) return null;

  return JSON.parse(raw) as RunCheckpoint;
}
