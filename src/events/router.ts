/**
 * Event routing engine.
 *
 * Matches incoming events against `event_routing_rule` records and
 * dispatches matching workflows to Hatchet for execution.
 */

import { context, trace } from "@opentelemetry/api";
import { admitRuns } from "billing/runCap";
import { getDb } from "db";
import {
  eventLogTable,
  eventRoutingRuleTable,
  eventSchemaTable,
  eventSubscriptionTable,
  workflowRunTable,
  workflowTable,
} from "db/schema";
import { and, desc, eq } from "drizzle-orm";
import jsonata from "jsonata";
import { JSONPath } from "jsonpath-plus";
import {
  endSpan,
  extractTraceContext,
  injectTraceContext,
  startRouterSpan,
} from "tracing/propagation";
import { z } from "zod";

import { cacheClient } from "lib/cache/client";
import { getHatchet } from "lib/hatchet";
import logger from "lib/logger";
import { matchEvent as matchCollectEvent } from "../dsl/collect-state";
import BatchAccumulator from "./batch-accumulator";
import { evaluateCel } from "./cel-evaluator";
import { withRetry, writeToDlq } from "./dlq";
import { validateEventData } from "./schema-validator";
import { resolveSchemaVersion } from "./schema-version-resolver";
import * as subscriptionCache from "./subscription-cache";
import { deliverToSubscriptions } from "./subscription-delivery";
import { withTimeout } from "./withTimeout";

import type { Redis } from "iovalkey";
import type { Enforcement } from "./schema-validator";
import type { VersionedSchema } from "./schema-version-resolver";
import type { OmniEvent } from "./types";

/**
 * CloudEvent type patterns that trigger the `tier:sync` Hatchet event.
 * Mirrors the authz:sync webhook pattern: incoming events are bridged
 * directly to a Hatchet event so the tier-sync workflow can react.
 */
const TIER_SYNC_EVENT_TYPES = new Set([
  "platform.plan.created",
  "platform.plan.updated",
  "platform.plan.deleted",
  "platform.plan_feature.created",
  "platform.plan_feature.updated",
  "platform.plan_feature.deleted",
]);

/**
 * The only event source trusted to trigger a tier sync.
 *
 * `tier:sync` calls Aether's admin reseed endpoint, which reseeds entitlements
 * across every affected subscription (a platform-wide side effect). Genuine
 * plan mutations are emitted by the Omni API under the `omni.platform` source.
 * Without this gate a tenant could POST a `platform.plan.updated` event to the
 * ingest API and amplify it into an admin-endpoint reseed across the
 * tenant/platform boundary, so the bridge fires only for platform-sourced
 * events.
 */
const PLATFORM_EVENT_SOURCE = "omni.platform";

// Hard ceiling on a single dispatch to Hatchet. The Hatchet client has no
// client-side timeout, so a wedged engine connection makes `event.push` hang
// forever inside the synchronous event consumer's handler, freezing the whole
// poll loop (the 2026-06-12 incident). Time-bounding the push lets a hung
// dispatch reject so the surrounding retry/DLQ handling runs and the consumer
// keeps draining instead of stalling.
const DISPATCH_TIMEOUT_MS = 15_000;

/** Push a `workflow:execute` dispatch to Hatchet, bounded by a timeout. */
const pushExecute = (
  hatchet: ReturnType<typeof getHatchet>,
  payload: Record<string, unknown>,
): Promise<unknown> =>
  withTimeout(
    hatchet.event.push("workflow:execute", payload),
    DISPATCH_TIMEOUT_MS,
    "dispatch:workflow:execute",
  );

/**
 * Bridge plan mutation CloudEvents to the `tier:sync` Hatchet event.
 *
 * When the Omni API emits `platform.plan.*` or `platform.plan_feature.*`
 * events, this function pushes a `tier:sync` event to Hatchet so the
 * tier-sync workflow can reseed entitlements via Aether.
 *
 * Follows the same pattern as the authz:sync webhook in vortex-api:
 * receive an event, push a Hatchet event, let the workflow handle it.
 */
export async function bridgeTierSyncEvent(
  event: OmniEvent,
  hatchet: ReturnType<typeof getHatchet>,
): Promise<void> {
  if (!TIER_SYNC_EVENT_TYPES.has(event.type)) return;

  // Trust boundary: only genuine platform events may trigger the reseed.
  // A tenant-forged `platform.plan.*` event carries a different source and is
  // ignored here even if it slips past the ingest-time source check.
  if (event.source !== PLATFORM_EVENT_SOURCE) {
    logger.warn("Ignoring tier-sync event from untrusted source", {
      eventId: event.id,
      type: event.type,
      source: event.source,
    });
    return;
  }

  try {
    const data = event.data as {
      planId?: string;
      appId?: string;
      entityType?: string;
    };

    await hatchet.event.push("tier:sync", {
      planId: data.planId,
      appId: data.appId,
      entityType: data.entityType,
      eventType: event.type,
      timestamp: event.timestamp ?? new Date().toISOString(),
    });

    logger.info("Bridged plan event to tier:sync", {
      eventId: event.id,
      type: event.type,
      planId: data.planId,
      appId: data.appId,
    });
  } catch (err) {
    logger.error("Failed to bridge plan event to tier:sync", {
      eventId: event.id,
      type: event.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Match a glob-style pattern against a value.
 *
 * Supports:
 * - `"*"` matches everything
 * - `"prefix.*"` matches `"prefix.anything"`
 * - `"exact"` matches exactly `"exact"`
 */
const matchGlobPattern = (pattern: string, value: string): boolean => {
  if (pattern === "*") return true;

  const regexPattern = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");

  const regex = new RegExp(`^${regexPattern}$`);
  return regex.test(value);
};

/**
 * Evaluate a JSONPath condition against event data.
 *
 * Returns `true` when `condition` is null (no filter) or when the
 * JSONPath expression returns a non-empty result set. Returns `false`
 * when the path matches nothing or on evaluation error.
 */
export const evaluateCondition = (
  condition: string | null,
  data: Record<string, unknown>,
): boolean => {
  if (condition === null) return true;

  try {
    // `wrap: true` ensures the result is always an array, even for scalar matches
    const result = JSONPath({ path: condition, json: data, wrap: true });
    return Array.isArray(result) && result.length > 0;
  } catch (err) {
    logger.warn("Failed to evaluate routing rule condition", {
      condition,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
};

/**
 * Apply a JSONata expression to transform event data.
 *
 * Returns transformed result on success. On evaluation error or when
 * `transform` is null, returns the original data unchanged.
 */
export const applyTransform = async (
  transform: string | null,
  data: Record<string, unknown>,
): Promise<unknown> => {
  if (transform === null) return data;

  try {
    const expr = jsonata(transform);
    const result = await expr.evaluate(data);

    if (result === undefined) {
      logger.warn(
        "Transform returned undefined, falling back to original data",
        {
          transform,
        },
      );
      return data;
    }

    return result;
  } catch (err) {
    logger.warn("Failed to apply routing rule transform", {
      transform,
      error: err instanceof Error ? err.message : String(err),
    });
    return data;
  }
};

/** Deduplication window for idempotency-key-based dedup (24 hours). */
const DEDUP_TTL_SECONDS = 86_400;

/** Zod schema for validating `batch` JSONB column from `event_routing_rule` */
const BatchConfigSchema = z.object({
  maxSize: z.number().positive(),
  maxWaitMs: z.number().positive(),
  partitionKey: z.string().optional(),
});

/**
 * Per-rule batch accumulator cache (keyed by rule ID).
 *
 * NOTE: accumulators are not removed when a rule is disabled/deleted.
 * Orphaned entries are inert (empty partitions, no timers) and will be
 * replaced if the rule is re-enabled. Periodic cleanup can be added if
 * the Map grows large enough to matter.
 */
const accumulators = new Map<string, BatchAccumulator>();

/** Flush all active batch accumulators (call during graceful shutdown) */
export async function shutdownAccumulators(): Promise<void> {
  await Promise.all([...accumulators.values()].map((acc) => acc.shutdown()));
  accumulators.clear();
}

/**
 * Check and mark an event as seen for idempotency.
 *
 * Uses Redis SET NX to atomically check-and-set a deduplication key keyed on
 * `dedupKey`. Callers pass the event's `idempotencyKey` (falling back to the
 * unique event `id`), NOT its `correlationId`: `correlationId` is intentionally
 * SHARED across related events for tracing, so keying dedup on it silently drops
 * every related event after the first. `idempotencyKey` (or the per-event `id`)
 * identifies a single delivery, so only a true redelivery is dropped.
 *
 * Returns `true` if this `dedupKey` has been seen before within the 24-hour TTL
 * (skip routing). Returns `false` if it is new (proceed), or when Redis is
 * unavailable or `dedupKey` is absent (fail open).
 *
 * Note: the dedup key is written before the workflow run is persisted.
 * In the event of a crash between the SET NX and a successful DB insert,
 * the event will be treated as a duplicate for up to 24 hours. This is an
 * accepted trade-off for simplicity; operators can clear the Redis key
 * manually to force re-processing.
 */
export const isDuplicate = async (
  cache: Redis | null,
  organizationId: string,
  dedupKey: string | undefined,
): Promise<boolean> => {
  if (!cache || !dedupKey) return false;

  try {
    const key = `dedup:${organizationId}:${dedupKey}`;
    // SET NX: returns "OK" on first write, null if key already existed
    const result = await cache.set(key, "1", "EX", DEDUP_TTL_SECONDS, "NX");
    return result === null; // null = already existed = duplicate
  } catch (err) {
    logger.warn("Dedup check failed, proceeding without deduplication", {
      organizationId,
      dedupKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
};

/**
 * Normalize an incoming event to CloudEvents v1.0 format.
 *
 * Adds missing CloudEvents fields while preserving existing ones.
 * This is backward-compatible, events without CloudEvents fields
 * get them added automatically.
 */
export function normalizeToCloudEvent(event: OmniEvent): OmniEvent {
  return {
    ...event,
    specversion: event.specversion ?? "1.0",
    time: event.time ?? event.timestamp,
    datacontenttype: event.datacontenttype ?? "application/json",
    omniorgid: event.omniorgid ?? event.organizationId,
  };
}

/**
 * Route an incoming event to matching workflows.
 *
 * Queries enabled routing rules for the event's organization, filters
 * by type/source glob patterns, then creates a workflow run and pushes
 * a `workflow:execute` event to Hatchet for each match.
 */
async function routeEvent(rawEvent: OmniEvent): Promise<void> {
  const event = normalizeToCloudEvent(rawEvent);
  const parentCtx = extractTraceContext(event.traceContext);
  const routerSpan = startRouterSpan(event.type, event.source, parentCtx);

  try {
    await context.with(trace.setSpan(parentCtx, routerSpan), async () => {
      const db = getDb();
      const hatchet = getHatchet();

      // Bridge plan mutation events to tier:sync (best-effort, never blocks routing)
      bridgeTierSyncEvent(event, hatchet);

      // Log this event for audit and replay (best-effort, never blocks routing)
      db.insert(eventLogTable)
        .values({
          type: event.type,
          source: event.source,
          subject: event.subject,
          organizationId: event.organizationId,
          data: event.data,
          correlationId: event.correlationId,
          schemaId: event.schemaId,
          timestamp: event.timestamp,
          specversion: event.specversion,
          dataschema: event.dataschema,
        })
        .catch((err) => {
          logger.warn("Failed to write event to event_log", {
            eventId: event.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });

      // Find enabled routing rules for this organization, highest priority first
      const rules = await db.query.eventRoutingRuleTable.findMany({
        where: and(
          eq(eventRoutingRuleTable.organizationId, event.organizationId),
          eq(eventRoutingRuleTable.enabled, true),
        ),
        orderBy: [desc(eventRoutingRuleTable.priority)],
      });

      // Filter rules whose patterns match this event
      const matchingRules = rules.filter((rule) => {
        if (!matchGlobPattern(rule.typePattern, event.type)) return false;

        // If the rule specifies a source pattern, it must also match
        if (
          rule.sourcePattern &&
          !matchGlobPattern(rule.sourcePattern, event.source)
        ) {
          return false;
        }

        // CEL condition takes precedence over legacy JSONPath condition
        if (rule.celCondition) {
          return evaluateCel(rule.celCondition, event);
        }

        // Fall back to legacy JSONPath condition
        if (!evaluateCondition(rule.condition, event.data)) return false;

        return true;
      });

      routerSpan.setAttribute(
        "vortex.routing.matched_rules",
        matchingRules.length,
      );

      // Skip if this exact delivery has already been processed (idempotency).
      // Dedup on `idempotencyKey`, falling back to the unique event `id`, NOT
      // `correlationId` (which is shared across related events). Runs before
      // subscription delivery and workflow routing so a redelivered event
      // neither double-delivers webhooks nor re-dispatches workflows.
      const dedupKey = event.idempotencyKey ?? event.id;
      if (await isDuplicate(cacheClient, event.organizationId, dedupKey)) {
        logger.info("Skipping duplicate event (already processed)", {
          eventId: event.id,
          idempotencyKey: event.idempotencyKey,
          correlationId: event.correlationId,
          matchedRuleCount: matchingRules.length,
        });
        return;
      }

      // Deliver to matching webhook subscriptions. This is independent of
      // workflow routing, so it must run for every event, including those that
      // match no routing rule (e.g. audit forwarding to Chronicle).
      try {
        const cacheKey = `subs:${event.organizationId}`;
        let subscriptions =
          subscriptionCache.get<(typeof eventSubscriptionTable.$inferSelect)[]>(
            cacheKey,
          );

        if (!subscriptions) {
          subscriptions = await db
            .select()
            .from(eventSubscriptionTable)
            .where(
              and(
                eq(eventSubscriptionTable.organizationId, event.organizationId),
                eq(eventSubscriptionTable.enabled, true),
              ),
            );
          subscriptionCache.set(cacheKey, subscriptions);
        }

        const matchingSubs = subscriptions.filter((sub) => {
          if (!matchGlobPattern(sub.typePattern, event.type)) return false;
          if (
            sub.sourcePattern &&
            !matchGlobPattern(sub.sourcePattern, event.source)
          )
            return false;
          return true;
        });

        if (matchingSubs.length > 0) {
          // Fire-and-forget, delivery has its own retry/DLQ
          deliverToSubscriptions(event, matchingSubs).catch((err) => {
            logger.error("Subscription delivery failed", {
              eventId: event.id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      } catch (err) {
        logger.warn("Failed to match event subscriptions", {
          eventId: event.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // No workflow routing beyond this point if no rules matched
      if (matchingRules.length === 0) {
        logger.debug("No routing rules matched", {
          eventId: event.id,
          type: event.type,
          organizationId: event.organizationId,
        });
        return;
      }

      // Validate event data against registered schema and migrate versions
      const eventSchemaName = event.schemaId ?? event.dataschema;
      const eventVersion = event.omnischemaversion;
      let eventData = event.data;

      if (eventSchemaName) {
        // Fetch all versions of this schema for validation and migration
        const allVersions = await db.query.eventSchemaTable.findMany({
          where: eq(eventSchemaTable.name, eventSchemaName),
        });

        // Find the version matching the event (or latest if unversioned)
        const matchedSchema = eventVersion
          ? allVersions.find((s) => s.version === eventVersion)
          : allVersions.sort((a, b) => b.version - a.version)[0];

        if (matchedSchema?.payloadSchema) {
          const result = validateEventData(event.data, {
            name: matchedSchema.name,
            enforcement: (matchedSchema.enforcement ?? "warn") as Enforcement,
            payloadSchema: matchedSchema.payloadSchema as Record<
              string,
              unknown
            >,
          });

          if (!result.valid) {
            logger.warn("Event failed schema validation", {
              eventId: event.id,
              schemaId: eventSchemaName,
              errors: result.errors,
            });

            for (const rule of matchingRules) {
              await writeToDlq(
                event,
                rule.id,
                new Error(
                  `Schema validation failed: ${result.errors.join(", ")}`,
                ),
                "SCHEMA_VALIDATION_ERROR",
                1,
              );
            }
            return;
          }
        }

        // Migrate event data to the latest schema version if needed
        if (eventVersion && allVersions.length > 0) {
          const latestVersion = Math.max(...allVersions.map((s) => s.version));

          if (eventVersion < latestVersion) {
            const migrationResult = await resolveSchemaVersion(
              event.data,
              eventVersion,
              latestVersion,
              allVersions as VersionedSchema[],
            );

            if (migrationResult.error) {
              logger.warn("Schema version migration failed", {
                eventId: event.id,
                schemaId: eventSchemaName,
                fromVersion: eventVersion,
                toVersion: latestVersion,
                error: migrationResult.error,
              });

              for (const rule of matchingRules) {
                await writeToDlq(
                  event,
                  rule.id,
                  new Error(migrationResult.error),
                  "SCHEMA_VERSION_MISMATCH",
                  1,
                );
              }
              return;
            }

            if (migrationResult.migrated) {
              logger.info("Migrated event data to latest schema version", {
                eventId: event.id,
                schemaId: eventSchemaName,
                fromVersion: eventVersion,
                toVersion: latestVersion,
              });

              // Re-validate migrated data against the target schema
              const latestSchema = allVersions.find(
                (s) => s.version === latestVersion,
              );

              if (latestSchema?.payloadSchema) {
                const postMigrationResult = validateEventData(
                  migrationResult.data,
                  {
                    name: latestSchema.name,
                    enforcement: (latestSchema.enforcement ??
                      "warn") as Enforcement,
                    payloadSchema: latestSchema.payloadSchema as Record<
                      string,
                      unknown
                    >,
                  },
                );

                if (!postMigrationResult.valid) {
                  logger.warn(
                    "Migrated event data failed target schema validation",
                    {
                      eventId: event.id,
                      schemaId: eventSchemaName,
                      fromVersion: eventVersion,
                      toVersion: latestVersion,
                      errors: postMigrationResult.errors,
                    },
                  );

                  for (const rule of matchingRules) {
                    await writeToDlq(
                      event,
                      rule.id,
                      new Error(
                        `Post-migration validation failed: ${postMigrationResult.errors.join(", ")}`,
                      ),
                      "SCHEMA_VERSION_MISMATCH",
                      1,
                    );
                  }
                  return;
                }
              }
            }

            eventData = migrationResult.data;
          }
        }
      }

      for (const rule of matchingRules) {
        const rawTransformed = await applyTransform(rule.transform, eventData);

        let transformedData: Record<string, unknown>;
        if (
          rawTransformed !== null &&
          typeof rawTransformed === "object" &&
          !Array.isArray(rawTransformed)
        ) {
          transformedData = rawTransformed as Record<string, unknown>;
        } else {
          if (rawTransformed !== eventData) {
            logger.warn(
              "Transform returned non-object result, using original event data",
              {
                workflowId: rule.workflowId,
                transform: rule.transform,
                resultType: Array.isArray(rawTransformed)
                  ? "array"
                  : typeof rawTransformed,
              },
            );
          }
          transformedData = eventData;
        }

        const workflow = await db.query.workflowTable.findFirst({
          where: and(
            eq(workflowTable.id, rule.workflowId),
            eq(workflowTable.isActive, true),
          ),
        });

        if (!workflow) continue;

        // Route through batch accumulator when rule has batch config
        if (rule.batch) {
          const parsed = BatchConfigSchema.safeParse(rule.batch);

          if (!parsed.success) {
            logger.warn("Invalid batch config on rule, skipping batch mode", {
              ruleId: rule.id,
              errors: parsed.error.issues,
            });
            // Fall through to non-batched dispatch below
          } else {
            const ruleId = rule.id;
            const workflowId = rule.workflowId;
            const organizationId = event.organizationId;
            let acc = accumulators.get(ruleId);

            if (!acc) {
              acc = new BatchAccumulator(
                ruleId,
                parsed.data,
                async (events, meta) => {
                  try {
                    // Re-fetch workflow at flush time to avoid stale closures
                    const currentWorkflow =
                      await db.query.workflowTable.findFirst({
                        where: and(
                          eq(workflowTable.id, workflowId),
                          eq(workflowTable.isActive, true),
                        ),
                      });

                    if (!currentWorkflow) {
                      logger.warn(
                        "Workflow deactivated during batch window, discarding batch",
                        {
                          ruleId,
                          workflowId,
                          batchSize: meta.size,
                        },
                      );
                      return;
                    }

                    // Enforce the monthly run cap once per batch run (outside
                    // the retry so a retried dispatch is not counted twice)
                    if (
                      !(await admitRuns({
                        organizationId: currentWorkflow.organizationId,
                        workflowId: currentWorkflow.id,
                        trigger: "event_batch",
                      }))
                    ) {
                      return;
                    }

                    await withRetry(async () => {
                      const engineWorkflowId = `event-${currentWorkflow.id}-${Date.now()}`;
                      const engineRunId = `run-${crypto.randomUUID()}`;

                      const [inserted] = await db
                        .insert(workflowRunTable)
                        .values({
                          workflowId: currentWorkflow.id,
                          engineWorkflowId,
                          engineRunId,
                          status: "pending",
                          input: {
                            events,
                            batchMetadata: meta,
                          },
                        })
                        .returning();

                      const traceCtx = injectTraceContext();

                      await pushExecute(hatchet, {
                        workflowId: engineWorkflowId,
                        runId: inserted.id,
                        organizationId,
                        traceContext: traceCtx,
                        triggerData: {
                          events,
                          batchMetadata: meta,
                        },
                        definition: currentWorkflow.definition,
                      });

                      await db
                        .update(workflowRunTable)
                        .set({ status: "running" })
                        .where(eq(workflowRunTable.id, inserted.id));
                    });
                  } catch (err) {
                    logger.error("Failed to dispatch batch after retries", {
                      ruleId,
                      workflowId,
                      batchSize: meta.size,
                      error: err instanceof Error ? err.message : String(err),
                    });

                    // Write all batch events to DLQ so none are silently lost
                    for (const batchEvent of events) {
                      await writeToDlq(
                        batchEvent as OmniEvent,
                        ruleId,
                        err,
                        "DISPATCH_ERROR",
                        3,
                      );
                    }
                  }
                },
              );
              accumulators.set(ruleId, acc);
            }

            await acc.add({ ...event, data: transformedData });
            continue;
          }
        }

        try {
          // Enforce the monthly run cap before starting the run (outside the
          // retry so a retried dispatch is not counted twice)
          if (
            !(await admitRuns({
              organizationId: workflow.organizationId,
              workflowId: workflow.id,
              trigger: "event",
            }))
          ) {
            continue;
          }

          const run = await withRetry(async () => {
            const engineWorkflowId = `event-${workflow.id}-${Date.now()}`;
            const engineRunId = `run-${crypto.randomUUID()}`;

            const [inserted] = await db
              .insert(workflowRunTable)
              .values({
                workflowId: workflow.id,
                engineWorkflowId,
                engineRunId,
                status: "pending",
                input: {
                  event: {
                    id: event.id,
                    type: event.type,
                    subject: event.subject,
                    source: event.source,
                    data: transformedData,
                    correlationId: event.correlationId,
                    timestamp: event.timestamp,
                  },
                },
              })
              .returning();

            // Inject trace context so downstream workflow execution continues the trace
            const traceCtx = injectTraceContext();

            await pushExecute(hatchet, {
              workflowId: engineWorkflowId,
              runId: inserted.id,
              organizationId: event.organizationId,
              traceContext: traceCtx,
              triggerData: {
                event: {
                  id: event.id,
                  type: event.type,
                  subject: event.subject,
                  source: event.source,
                  data: transformedData,
                  correlationId: event.correlationId,
                  timestamp: event.timestamp,
                },
              },
              definition: workflow.definition,
            });

            // Optimistically mark as running after successful Hatchet push
            await db
              .update(workflowRunTable)
              .set({ status: "running" })
              .where(eq(workflowRunTable.id, inserted.id));

            return inserted;
          });

          logger.info("Routed event to workflow", {
            eventId: event.id,
            type: event.type,
            workflowId: workflow.id,
            runId: run.id,
          });
        } catch (err) {
          logger.error("Failed to route event after retries", {
            eventId: event.id,
            workflowId: workflow.id,
            error: err instanceof Error ? err.message : String(err),
          });

          await writeToDlq(event, rule.id, err, "DISPATCH_ERROR", 3);
        }
      }

      // Check if this event completes or times out any pending collect steps
      try {
        const { completed: completedCollects, timedOut: timedOutCollects } =
          await matchCollectEvent(event);

        for (const completed of completedCollects) {
          logger.info("Collect step completed, resuming workflow", {
            eventId: event.id,
            workflowRunId: completed.workflowRunId,
            stepId: completed.stepId,
            correlationValue: completed.correlationValue,
            receivedEvents: Object.keys(completed.receivedEvents),
          });

          const traceCtx = injectTraceContext();

          await pushExecute(hatchet, {
            workflowId: `collect-resume-${completed.workflowRunId}`,
            runId: completed.workflowRunId,
            organizationId: event.organizationId,
            traceContext: traceCtx,
            triggerData: {
              _collectResume: true,
              stepId: completed.stepId,
              collectedEvents: completed.receivedEvents,
              correlationValue: completed.correlationValue,
            },
          });
        }

        // Notify timed-out workflows so they don't dangle
        for (const timedOut of timedOutCollects) {
          logger.warn("Collect step timed out, notifying workflow", {
            eventId: event.id,
            workflowRunId: timedOut.workflowRunId,
            stepId: timedOut.stepId,
          });

          const traceCtx = injectTraceContext();

          await pushExecute(hatchet, {
            workflowId: `collect-timeout-${timedOut.workflowRunId}`,
            runId: timedOut.workflowRunId,
            organizationId: event.organizationId,
            traceContext: traceCtx,
            triggerData: {
              _collectTimeout: true,
              stepId: timedOut.stepId,
              correlationValue: timedOut.correlationValue,
            },
          });
        }
      } catch (err) {
        logger.warn("Failed to check collect step matches", {
          eventId: event.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    endSpan(routerSpan);
  } catch (err) {
    endSpan(routerSpan, err);
    throw err;
  }
}

export default routeEvent;
