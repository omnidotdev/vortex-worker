/**
 * Monthly run-cap admission, independent of any concrete database or billing
 * client so it can be exercised directly in tests.
 *
 * Every path in the worker that starts a workflow run (trigger runners, the
 * event router, the schedule flusher, subworkflows) asks this for admission
 * immediately before inserting the run. Admission atomically counts the run in
 * the durable `usage_counter` shared with vortex-api, so the monthly allowance
 * holds across both services and survives workflow deletion.
 *
 * A refused run is never dropped silently: the rejection is logged, reported to
 * Aether as `rejected_executions`, and surfaced in the workflow's run history as
 * a terminal "run limit reached" marker (throttled per workflow)
 */

import { UNLIMITED } from "./entitlements";

/** Meter shared with vortex-api for workflow runs and function invocations */
export const EXECUTIONS_METER = "executions";

/** Feature key carrying the monthly execution allowance */
export const MAX_EXECUTIONS_KEY = "max_executions_per_month";

/** User-facing reason stored on the marker run */
export const RUN_LIMIT_REACHED_MESSAGE =
  "Run limit reached: this workspace has used all of its runs for the month. Upgrade your plan to keep running workflows.";

/** First day of the current UTC calendar month as `YYYY-MM-DD` */
export const currentPeriodStart = (now: Date = new Date()): string =>
  `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;

/** Storage seam for the durable usage counter */
export interface UsageStore {
  /**
   * Atomically add `units` when the new total stays within `limit`
   * (`UNLIMITED` always admits). Returns whether the units were admitted
   */
  reserve(
    organizationId: string,
    meterKey: string,
    periodStart: string,
    units: number,
    limit: number,
  ): Promise<boolean>;
}

/** What is being admitted */
export interface RunRequest {
  organizationId: string;
  /** Saved workflow the run belongs to (null for ad-hoc DSL runs) */
  workflowId: string | null;
  /** Trigger source, recorded on the rejection marker (e.g. `kafka`) */
  trigger: string;
  /** Runs to admit at once (default 1) */
  units?: number;
}

/** A refused request, handed to the rejection sink */
export type RunRejection = Required<Omit<RunRequest, "workflowId">> & {
  workflowId: string | null;
};

export interface RunAdmissionDeps {
  /** False when billing is not configured (self-hosted): admit everything */
  billingEnabled: boolean;
  /** Monthly execution allowance for the workspace (`-1` unlimited) */
  getRunLimit: (organizationId: string) => Promise<number>;
  store: UsageStore;
  /** Make the refusal visible (marker run, metering, logs) */
  onRejected: (rejection: RunRejection) => Promise<void>;
  now?: () => Date;
}

/**
 * Build the admission check. Resolves `true` when the run(s) may start (and
 * have been counted), `false` when the monthly cap is reached (the caller must
 * skip the run). Storage errors propagate so a run is never started uncounted
 */
export const createRunAdmission =
  ({
    billingEnabled,
    getRunLimit,
    store,
    onRejected,
    now = () => new Date(),
  }: RunAdmissionDeps) =>
  async ({
    organizationId,
    workflowId,
    trigger,
    units = 1,
  }: RunRequest): Promise<boolean> => {
    if (!billingEnabled) return true;

    const limit = await getRunLimit(organizationId);

    // Store guards the upsert; also reject a request larger than the
    // whole allowance up front since the insert branch is unguarded
    const admitted =
      (limit === UNLIMITED || units <= limit) &&
      (await store.reserve(
        organizationId,
        EXECUTIONS_METER,
        currentPeriodStart(now()),
        units,
        limit,
      ));

    if (!admitted) {
      await onRejected({ organizationId, workflowId, trigger, units });
    }

    return admitted;
  };

export interface RejectionRecorderDeps {
  /** Write the visible marker run for a workflow */
  writeMarker: (rejection: RunRejection) => Promise<void>;
  /** Report refused runs to metering (e.g. Aether `rejected_executions`) */
  reportRejected: (organizationId: string, units: number) => void;
  /** Log the refusal */
  log: (rejection: RunRejection) => void;
  /** Minimum gap between markers for the same workflow */
  intervalMs?: number;
  now?: () => number;
}

/** Upper bound on tracked workflows so the throttle map cannot grow unbounded */
const MAX_TRACKED = 10_000;

/**
 * Build the rejection sink. A trigger at its cap can fire many times a second,
 * so the marker run and the metering report are throttled per workflow: the
 * first refusal writes a marker immediately, later ones within the interval are
 * tallied and reported (as one delta) with the next marker. Never throws, so a
 * failure to record cannot break a trigger loop
 */
export const createRejectionRecorder = ({
  writeMarker,
  reportRejected,
  log,
  intervalMs = 60 * 60 * 1_000,
  now = () => Date.now(),
}: RejectionRecorderDeps) => {
  const state = new Map<string, { lastMarkerAt: number; pending: number }>();

  return async (rejection: RunRejection): Promise<void> => {
    log(rejection);

    const key = rejection.workflowId ?? `org:${rejection.organizationId}`;
    const entry = state.get(key);
    const at = now();

    if (entry && at - entry.lastMarkerAt < intervalMs) {
      entry.pending += rejection.units;
      return;
    }

    const units = rejection.units + (entry?.pending ?? 0);

    state.delete(key);
    state.set(key, { lastMarkerAt: at, pending: 0 });

    if (state.size > MAX_TRACKED) {
      const oldest = state.keys().next().value;
      if (oldest !== undefined) state.delete(oldest);
    }

    try {
      reportRejected(rejection.organizationId, units);

      if (rejection.workflowId) await writeMarker(rejection);
    } catch {
      // Recording is best effort; the refusal itself already happened
    }
  };
};
