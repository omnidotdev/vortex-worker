/**
 * Monthly run cap for every run the worker starts.
 *
 * Wires the pure admission logic in `./runAdmission` to the real collaborators:
 * Aether entitlements (with not-found = free tier and unavailable = last known
 * plan, never unlimited), the durable `usage_counter` owned by vortex-api, and
 * the run history for the visible "run limit reached" marker.
 *
 * Every trigger runner, the event router, the schedule flusher, and subworkflow
 * starts call {@link admitRuns} immediately before inserting a run, and skip
 * the run when it resolves `false`
 */

import { createBillingProvider } from "@omnidotdev/providers/billing";
import { getDb } from "db";
import { usageCounterTable, workflowRunTable, workflowTable } from "db/schema";
import { and, count, eq, gte, sql } from "drizzle-orm";

import logger from "lib/logger";
import {
  UNLIMITED,
  createEntitlementsResolver,
  resolveLimit,
} from "./entitlements";
import {
  MAX_EXECUTIONS_KEY,
  RUN_LIMIT_REACHED_MESSAGE,
  createRejectionRecorder,
  createRunAdmission,
} from "./runAdmission";
import { recordUsage } from "./usageClient";

import type { DefaultLimits } from "./entitlements";
import type { RunRequest, UsageStore } from "./runAdmission";

const APP_ID = "vortex";

/**
 * Monthly execution allowance per tier, used when a workspace has no billing
 * account (free), when Aether is unreachable before any plan was seen (free),
 * or when a plan omits or garbles the value (that tier's allowance). Mirrors
 * the Vortex tiers in omni-api `planConfigs.ts` (the SSOT) and vortex-api
 */
const DEFAULT_LIMITS: DefaultLimits = {
  // catalog-snapshot: vortex max_executions_per_month (omni-api planConfigs.ts)
  [MAX_EXECUTIONS_KEY]: { free: 2500, pro: 50_000, team: 250_000 },
};

let resolver: ReturnType<typeof createEntitlementsResolver> | null = null;

/** Lazily build the entitlements resolver from the current environment */
const getResolver = () => {
  if (!resolver) {
    const baseUrl = process.env.BILLING_API_URL;

    resolver = createEntitlementsResolver({
      billing: createBillingProvider(
        baseUrl
          ? {
              provider: "aether",
              baseUrl,
              serviceApiKey: process.env.BILLING_SERVICE_API_KEY,
              appId: APP_ID,
            }
          : {},
      ),
      appId: APP_ID,
    });
  }

  return resolver;
};

/** Postgres error code for a missing relation */
const UNDEFINED_TABLE = "42P01";

let warnedMissingCounter = false;

/** Whether an error (possibly wrapped by drizzle) is a missing-table error */
const isMissingTable = (err: unknown): boolean => {
  const code =
    (err as { code?: string })?.code ??
    (err as { cause?: { code?: string } })?.cause?.code;
  return code === UNDEFINED_TABLE;
};

/**
 * Fallback while `usage_counter` does not exist yet (the worker deployed ahead
 * of the vortex-api migration that creates it): admit against this month's run
 * rows instead, so the cap still holds rather than every run failing or the
 * cap disappearing
 */
const reserveByRunCount = async (
  organizationId: string,
  periodStart: string,
  units: number,
  limit: number,
): Promise<boolean> => {
  if (limit === UNLIMITED) return true;

  const [row] = await getDb()
    .select({ runs: count() })
    .from(workflowRunTable)
    .innerJoin(workflowTable, eq(workflowRunTable.workflowId, workflowTable.id))
    .where(
      and(
        eq(workflowTable.organizationId, organizationId),
        gte(workflowRunTable.startedAt, new Date(`${periodStart}T00:00:00Z`)),
      ),
    );

  return (row?.runs ?? 0) + units <= limit;
};

/** Postgres-backed store over the shared `usage_counter` table */
const dbUsageStore: UsageStore = {
  async reserve(organizationId, meterKey, periodStart, units, limit) {
    try {
      const rows = await getDb()
        .insert(usageCounterTable)
        .values({ organizationId, meterKey, periodStart, count: units })
        .onConflictDoUpdate({
          target: [
            usageCounterTable.organizationId,
            usageCounterTable.meterKey,
            usageCounterTable.periodStart,
          ],
          set: {
            count: sql`${usageCounterTable.count} + excluded.count`,
            updatedAt: sql`now()`,
          },
          ...(limit !== UNLIMITED && {
            setWhere: sql`${usageCounterTable.count} + excluded.count <= ${limit}`,
          }),
        })
        .returning({ count: usageCounterTable.count });

      // The guarded update affects no row (and returns nothing) at the cap
      return rows.length > 0;
    } catch (err) {
      if (!isMissingTable(err)) throw err;

      if (!warnedMissingCounter) {
        warnedMissingCounter = true;
        logger.warn(
          "usage_counter table missing, enforcing the run cap from run history until vortex-api migrates",
        );
      }

      return reserveByRunCount(organizationId, periodStart, units, limit);
    }
  },
};

const recordRejection = createRejectionRecorder({
  log: ({ organizationId, workflowId, trigger, units }) =>
    logger.warn("Run skipped: monthly run limit reached", {
      organizationId,
      workflowId,
      trigger,
      units,
    }),
  reportRejected: (organizationId, units) => {
    void recordUsage(
      "organization",
      organizationId,
      "rejected_executions",
      units,
    );
  },
  writeMarker: async ({ workflowId, trigger }) => {
    const at = new Date();

    // Terminal, never-executed marker so the workspace sees why runs stopped;
    // it is not counted against the allowance
    await getDb()
      .insert(workflowRunTable)
      .values({
        workflowId,
        engineWorkflowId: `limit-${workflowId}-${at.getTime()}`,
        engineRunId: `limit-${crypto.randomUUID()}`,
        status: "cancelled",
        startedAt: at,
        completedAt: at,
        input: { trigger, skippedAt: at.toISOString() },
        error: RUN_LIMIT_REACHED_MESSAGE,
      })
      .catch((err) => {
        logger.error("Failed to record run limit marker", {
          workflowId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  },
});

/**
 * Admit run(s) against the workspace's monthly run cap, counting them.
 *
 * Resolves `false` when the cap is reached; the caller must then skip the run.
 * Self-hosted deployments (no `BILLING_API_URL`) are uncapped
 */
export const admitRuns = (request: RunRequest): Promise<boolean> =>
  createRunAdmission({
    billingEnabled: !!process.env.BILLING_API_URL,
    getRunLimit: async (organizationId) =>
      resolveLimit(
        await getResolver().resolve(organizationId),
        MAX_EXECUTIONS_KEY,
        DEFAULT_LIMITS,
        APP_ID,
      ),
    store: dbUsageStore,
    onRejected: recordRejection,
  })(request);
