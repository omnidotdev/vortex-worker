/**
 * Subscription delivery engine.
 *
 * Delivers events to webhook subscribers via HMAC-signed HTTP POSTs.
 *
 * Every delivery is a `subscription_delivery` row created before the first
 * attempt (status `queued` until it settles), and every HTTP attempt is a
 * `subscription_delivery_attempt` row (outcome, HTTP status, attempt number,
 * timings, error class; never the request body, headers, or secret). A failed attempt is retried with capped,
 * jittered exponential backoff up to a bounded number of attempts, then the
 * delivery is dead-lettered (`status = dlq`) and surfaced as an error log line,
 * a Sentry event (when `SENTRY_DSN` is set), and an operator alert email
 * through Herald, at most one an hour per subscription (per organization for
 * account and workspace deletions). A delivery that cannot be recorded fails the event
 * (logged, then thrown) so the router retries the event instead of sending
 * it untracked.
 *
 * Receivers get a stable `X-Vortex-Event-Id` and `X-Vortex-Delivery-Id` on
 * every attempt so they can dedupe retries and redeliveries.
 */

import { getDb } from "db";
import {
  eventSubscriptionTable,
  subscriptionDeliveryAttemptTable,
  subscriptionDeliveryTable,
} from "db/schema";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import jsonata from "jsonata";

import { opsAlert } from "lib/alerts/opsAlert";
import { openTargetUrl } from "lib/crypto/targetUrl";
import { toHeaderLine } from "lib/emailSafety";
import logger from "lib/logger";
import Sentry from "lib/sentry";
import { OutboundRequestBlockedError, guardedFetch } from "lib/ssrf";

import type { EventSubscription } from "db/schema";
import type { OpsAlert, OpsAlertOutcome } from "lib/alerts/opsAlert";
import type { OmniEvent } from "./types";

/** Per-attempt HTTP timeout */
const ATTEMPT_TIMEOUT_MS = 10_000;
/** JSONata transform timeout */
const TRANSFORM_TIMEOUT_MS = 5_000;
/** Hard ceiling on attempts per delivery, whatever the subscription asks */
export const MAX_ATTEMPTS_CAP = 10;
/**
 * Account and workspace deletions. A receiver that never gets one keeps a
 * deleted customer's data, so these may be retried for about a day
 */
const DELETION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "gatekeeper.user.deleted",
  "gatekeeper.organization.deleted",
]);
/** Ceiling on attempts for a deletion: at one an hour, about a day */
export const DELETION_MAX_ATTEMPTS_CAP = 30;
/**
 * How long a deletion may keep failing before operators hear about it. Long
 * enough for a restart or a deploy to pass, and far sooner than giving up, so a
 * wrong signing secret is not first noticed a day later
 */
const DELETION_FAILING_ALERT_MS = 20 * 60 * 1000;
/** Backoff floor and ceiling */
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
/**
 * How long a claimed delivery stays hidden from other pollers while its
 * attempt is in flight. Longer than one attempt (transform + HTTP timeout),
 * so a crashed worker's claim simply expires and the delivery is retried
 */
const CLAIM_LEASE_MS = 2 * 60 * 1000;
/** Retry poller cadence and batch size */
const POLL_INTERVAL_MS = 5_000;
const POLL_BATCH_SIZE = 20;
/** Longest stored error message */
const MAX_ERROR_LENGTH = 300;

/**
 * Status of a delivery awaiting an attempt. New rows use `queued`, which the
 * previous worker release never polls (it resent rows without a stored body
 * as a stub), so mixed-version rollouts cannot mis-send them. `pending` is the
 * legacy status, still claimed so old retries finish
 */
const QUEUED_STATUSES = ["queued", "pending"] as const;

/**
 * Why an attempt failed. `payload` and `blocked` are permanent (retrying
 * cannot help); `unavailable` means the subscription was disabled or deleted;
 * `target` means the sealed target URL could not be opened (a missing or
 * mismatched `ENCRYPTION_KEY`), retried so a fixed key lets it finish
 */
export type DeliveryErrorClass =
  | "http_4xx"
  | "http_5xx"
  | "http_other"
  | "timeout"
  | "network"
  | "blocked"
  | "payload"
  | "unavailable"
  | "target";

const PERMANENT_ERROR_CLASSES: ReadonlySet<DeliveryErrorClass> = new Set([
  "payload",
  "blocked",
]);

/**
 * Source event snapshot stored on the delivery row. Each attempt rebuilds the
 * request body from it, so the body itself is never persisted
 */
export type DeliveryEventSnapshot = Pick<
  OmniEvent,
  | "specversion"
  | "id"
  | "type"
  | "source"
  | "subject"
  | "data"
  | "timestamp"
  | "organizationId"
  | "correlationId"
>;

/** A delivery row as the engine needs it */
export type DeliveryRecord = {
  id: string;
  subscriptionId: string;
  eventId: string;
  eventType: string;
  organizationId: string;
  attempts: number;
  event: unknown;
  /** Legacy stored body, only on rows created before event snapshots */
  payload: unknown;
};

/** Outcome of one HTTP attempt */
export type AttemptResult =
  | { outcome: "succeeded"; httpStatus: number }
  | {
      outcome: "failed";
      httpStatus: number | null;
      errorClass: DeliveryErrorClass;
      error: string;
    };

type TimedAttemptResult = AttemptResult & {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
};

/** Persistence the engine needs, injectable for tests */
export type DeliveryStore = {
  /**
   * Record a delivery unless one already exists for this subscription and
   * event (a retried event). Returns `null` when it already exists
   */
  createDelivery: (values: {
    subscriptionId: string;
    eventId: string;
    eventType: string;
    organizationId: string;
    event: DeliveryEventSnapshot;
    nextRetryAt: string;
  }) => Promise<{ id: string } | null>;
  recordAttempt: (values: {
    deliveryId: string;
    subscriptionId: string;
    organizationId: string;
    attempt: number;
    outcome: "succeeded" | "failed";
    httpStatus: number | null;
    errorClass: DeliveryErrorClass | null;
    error: string | null;
    durationMs: number;
    startedAt: string;
    finishedAt: string;
  }) => Promise<void>;
  /**
   * Update a delivery still awaiting the attempt this worker claimed (status
   * queued/pending and `attempts` unchanged). Returns false when another
   * writer got there first, so a stale worker never overwrites the outcome
   */
  updateDelivery: (
    id: string,
    expectedAttempts: number,
    patch: {
      status?: "queued" | "delivered" | "dlq" | "failed";
      attempts?: number;
      httpStatus?: number | null;
      errorClass?: DeliveryErrorClass | null;
      error?: string | null;
      lastAttemptAt?: string;
      nextRetryAt?: string | null;
      completedAt?: string | null;
    },
  ) => Promise<boolean>;
  /** Atomically claim due queued deliveries, leasing them until `leaseUntil` */
  claimDue: (
    now: Date,
    leaseUntil: Date,
    limit: number,
  ) => Promise<DeliveryRecord[]>;
  getSubscription: (id: string) => Promise<EventSubscription | undefined>;
};

/** Dependencies of the engine, injectable for tests */
export type DeliveryDeps = {
  store: DeliveryStore;
  send: typeof guardedFetch;
  now: () => Date;
  random: () => number;
  /** Operator alert channel (Herald email); the env-configured one by default */
  alert?: (alert: OpsAlert) => Promise<OpsAlertOutcome>;
};

/** Typed error for HTTP delivery failures with status code */
class DeliveryHttpError extends Error {
  readonly httpStatus: number;

  constructor(httpStatus: number) {
    super(`HTTP ${httpStatus}`);
    this.name = "DeliveryHttpError";
    this.httpStatus = httpStatus;
  }
}

/** Typed error for a sealed target URL that could not be opened */
class DeliveryTargetError extends Error {
  constructor() {
    super("Target URL could not be decrypted");
    this.name = "DeliveryTargetError";
  }
}

/**
 * Open the subscription's stored target for this attempt only. The decrypt
 * error is replaced so nothing about the stored value reaches a log or the
 * attempt record
 */
const openDeliveryTarget = (stored: string): string => {
  try {
    return openTargetUrl(stored);
  } catch {
    throw new DeliveryTargetError();
  }
};

/** Typed error for a request body that could not be built */
class DeliveryPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryPayloadError";
  }
}

/**
 * Summarize an error for logs without its message. ORM errors embed the
 * failed query's parameters (event data) in the message, and fetch errors can
 * echo the target URL, so only the error name and code are logged
 */
const errorSummary = (err: unknown): string => {
  if (!(err instanceof Error)) return typeof err;
  const code =
    (err as { code?: unknown }).code ??
    (err.cause as { code?: unknown } | undefined)?.code;
  return code ? `${err.name}: ${String(code)}` : err.name;
};

/**
 * Sign a payload string with HMAC-SHA256.
 */
const signPayload = async (
  secret: string,
  payload: string,
): Promise<string> => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload),
  );
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/** Header carrying the delivery time, in Unix seconds */
export const TIMESTAMP_HEADER = "X-Vortex-Timestamp";

/** Header carrying the HMAC over `<timestamp>.<body>` */
export const TIMESTAMPED_SIGNATURE_HEADER = "X-Vortex-Signature-V2";

/**
 * Build the signature headers for one delivery attempt.
 *
 * The body-only signature (in the subscription's configured header) is kept for
 * receivers that verify it today. The timestamped signature binds the delivery
 * time into the MAC, so a receiver that checks it can reject a captured delivery
 * replayed outside its tolerance window. Every attempt, retries included, is
 * signed with a fresh timestamp
 */
export const buildSignatureHeaders = async (
  subscription: Pick<EventSubscription, "hmacSecret" | "signatureHeader">,
  payloadStr: string,
  nowMs: number = Date.now(),
): Promise<Record<string, string>> => {
  const timestamp = Math.floor(nowMs / 1000).toString();
  const [bodySignature, timestampedSignature] = await Promise.all([
    signPayload(subscription.hmacSecret, payloadStr),
    signPayload(subscription.hmacSecret, `${timestamp}.${payloadStr}`),
  ]);
  return {
    [subscription.signatureHeader]: bodySignature,
    [TIMESTAMP_HEADER]: timestamp,
    [TIMESTAMPED_SIGNATURE_HEADER]: timestampedSignature,
  };
};

/**
 * Total attempts allowed for an event to a subscription: the first attempt plus
 * `maxRetries` retries, clamped to [1, MAX_ATTEMPTS_CAP], or to
 * [1, DELETION_MAX_ATTEMPTS_CAP] for an account or workspace deletion
 */
export const maxAttemptsFor = (
  subscription: { maxRetries: number },
  eventType: string,
): number =>
  Math.min(
    Math.max(Math.trunc(subscription.maxRetries) + 1, 1),
    DELETION_EVENT_TYPES.has(eventType)
      ? DELETION_MAX_ATTEMPTS_CAP
      : MAX_ATTEMPTS_CAP,
  );

/**
 * Delay after attempt number `attemptsMade`, before jitter: exponential from
 * the subscription's initial backoff, floored and capped
 */
const baseBackoffMs = (
  attemptsMade: number,
  subscription: { initialBackoffMs: number; backoffMultiplier: number },
): number => {
  const initial = Math.max(subscription.initialBackoffMs, MIN_BACKOFF_MS);
  const multiplier = Math.max(subscription.backoffMultiplier, 1);
  const exponent = Math.max(attemptsMade - 1, 0);
  return Math.min(initial * multiplier ** exponent, MAX_BACKOFF_MS);
};

/**
 * Delay before the retry that follows attempt number `attemptsMade`: the base
 * backoff with +/-20% jitter, so retries of one outage do not arrive in
 * lockstep
 */
export const backoffDelayMs = (
  attemptsMade: number,
  subscription: { initialBackoffMs: number; backoffMultiplier: number },
  random: () => number = Math.random,
): number => {
  const jittered =
    baseBackoffMs(attemptsMade, subscription) * (0.8 + 0.4 * random());
  return Math.round(Math.min(jittered, MAX_BACKOFF_MS));
};

/**
 * Whether attempt number `attempt` is the first one a delivery makes after
 * failing for DELETION_FAILING_ALERT_MS. Worked out from the retry policy
 * instead of remembered, so it is true once per delivery whichever worker makes
 * the attempt, and after a restart
 */
const isFirstLateAttempt = (
  attempt: number,
  subscription: { initialBackoffMs: number; backoffMultiplier: number },
): boolean => {
  let before = 0;
  for (let made = 1; made < attempt - 1; made++)
    before += baseBackoffMs(made, subscription);
  if (attempt < 2 || before >= DELETION_FAILING_ALERT_MS) return false;
  return (
    before + baseBackoffMs(attempt - 1, subscription) >=
    DELETION_FAILING_ALERT_MS
  );
};

/** Map an HTTP status to its error class */
const httpErrorClass = (status: number): DeliveryErrorClass => {
  if (status >= 500) return "http_5xx";
  if (status >= 400) return "http_4xx";
  return "http_other";
};

/**
 * Classify a failed attempt and produce a body-free, secret-free message.
 * Raw exception messages are not stored: a fetch error can echo the target
 * URL (which may carry a token) and a transform error can echo payload values
 */
export const classifyError = (
  err: unknown,
): {
  errorClass: DeliveryErrorClass;
  httpStatus: number | null;
  error: string;
} => {
  if (err instanceof DeliveryHttpError) {
    return {
      errorClass: httpErrorClass(err.httpStatus),
      httpStatus: err.httpStatus,
      error: `HTTP ${err.httpStatus}`,
    };
  }
  if (err instanceof DeliveryPayloadError) {
    return { errorClass: "payload", httpStatus: null, error: err.message };
  }
  if (err instanceof DeliveryTargetError) {
    return { errorClass: "target", httpStatus: null, error: err.message };
  }
  if (
    err instanceof OutboundRequestBlockedError &&
    err.reason === "unresolvable"
  ) {
    // A DNS answer can be missing transiently, so this one is retried
    return {
      errorClass: "network",
      httpStatus: null,
      error: "Target hostname did not resolve",
    };
  }
  if (err instanceof OutboundRequestBlockedError) {
    return {
      errorClass: "blocked",
      httpStatus: null,
      error: `Target refused by the outbound guard (${err.reason})`,
    };
  }
  const name = err instanceof Error ? err.name : "Error";
  if (name === "TimeoutError" || name === "AbortError") {
    return {
      errorClass: "timeout",
      httpStatus: null,
      error: `Timed out after ${ATTEMPT_TIMEOUT_MS}ms`,
    };
  }
  return {
    errorClass: "network",
    httpStatus: null,
    error: errorSummary(err).slice(0, MAX_ERROR_LENGTH),
  };
};

/**
 * Snapshot the fields of an event that payload building needs, as plain JSON
 * (prototype-free values from upstream parsers are normalized here)
 */
export const toEventSnapshot = (event: OmniEvent): DeliveryEventSnapshot =>
  JSON.parse(
    JSON.stringify({
      specversion: event.specversion,
      id: event.id,
      type: event.type,
      source: event.source,
      subject: event.subject,
      data: event.data,
      timestamp: event.timestamp,
      organizationId: event.organizationId,
      correlationId: event.correlationId,
    }),
  );

/** Validate a stored snapshot, returning null when unusable */
const parseSnapshot = (value: unknown): DeliveryEventSnapshot | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.id !== "string" ||
    typeof v.type !== "string" ||
    typeof v.source !== "string" ||
    typeof v.organizationId !== "string" ||
    !v.data ||
    typeof v.data !== "object"
  ) {
    return null;
  }
  return v as unknown as DeliveryEventSnapshot;
};

/**
 * Build the serialized request body for a subscription. JSON.stringify is the
 * normalization point: JSONata results are null-prototype objects, which are
 * fine to serialize but must never be handed to the ORM
 */
export const buildPayloadBody = async (
  event: DeliveryEventSnapshot,
  subscription: Pick<EventSubscription, "payloadMode" | "transform">,
): Promise<string> => {
  let payload: unknown =
    subscription.payloadMode === "envelope"
      ? {
          specversion: "1.0",
          id: event.id,
          type: event.type,
          source: event.source,
          subject: event.subject,
          time: event.timestamp,
          data: event.data,
          organizationid: event.organizationId,
          correlationid: event.correlationId,
        }
      : event.data;

  if (subscription.transform) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expression = jsonata(subscription.transform);
      payload = await Promise.race([
        expression.evaluate(payload),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new DeliveryPayloadError("Transform timed out")),
            TRANSFORM_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (err) {
      if (err instanceof DeliveryPayloadError) throw err;
      // JSONata error codes (e.g. T2001) identify the failure without echoing
      // payload values
      const code =
        err && typeof err === "object" && "code" in err
          ? ` (${String((err as { code: unknown }).code)})`
          : "";
      throw new DeliveryPayloadError(`Transform failed${code}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const body = JSON.stringify(payload ?? null);
  if (body === undefined) {
    throw new DeliveryPayloadError("Payload is not serializable");
  }
  return body;
};

/**
 * Make one HTTP attempt. Never throws: every failure becomes a classified
 * result. `body` is a prebuilt legacy body; otherwise it is built from the
 * snapshot
 */
const attemptDelivery = async (
  deps: DeliveryDeps,
  delivery: { id: string; eventId: string; eventType: string },
  subscription: EventSubscription,
  source: { snapshot: DeliveryEventSnapshot } | { body: string },
  attempt: number,
): Promise<TimedAttemptResult> => {
  const started = deps.now();
  let result: AttemptResult;

  try {
    const body =
      "body" in source
        ? source.body
        : await buildPayloadBody(source.snapshot, subscription);
    const signatureHeaders = await buildSignatureHeaders(
      subscription,
      body,
      deps.now().getTime(),
    );
    const targetUrl = openDeliveryTarget(subscription.targetUrl);

    // Outbound guard: http(s) only, resolved address vetted and pinned,
    // redirects re-vetted. Only platform subscriptions may use the internal
    // host whitelist
    const response = await deps.send(
      targetUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...signatureHeaders,
          "X-Vortex-Event-Type": delivery.eventType,
          // Stable across attempts and redeliveries, for receiver dedupe
          "X-Vortex-Event-Id": delivery.eventId,
          "X-Vortex-Delivery-Id": delivery.id,
          "X-Vortex-Delivery-Attempt": String(attempt),
        },
        body,
        // Never follow: a 301/302 would replay the POST as a bodyless GET and
        // a 2xx on it would read as delivered. A 3xx is a failed attempt
        redirect: "manual",
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      },
      { organizationId: subscription.organizationId },
    );

    // The response body is never read or stored; release the connection
    await response.body?.cancel().catch(() => undefined);

    if (!response.ok) throw new DeliveryHttpError(response.status);
    result = { outcome: "succeeded", httpStatus: response.status };
  } catch (err) {
    result = { outcome: "failed", ...classifyError(err) };
  }

  const finished = deps.now();
  return {
    ...result,
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    durationMs: Math.max(finished.getTime() - started.getTime(), 0),
  };
};

/** Longest subscription name put in an alert subject */
const ALERT_NAME_LENGTH = 80;

/**
 * A subscription's name for an alert. A tenant names its subscription, so the
 * name is flattened to one short line before it goes into a subject
 */
const alertName = (name: string): string =>
  toHeaderLine(name).slice(0, ALERT_NAME_LENGTH);

/**
 * Tell operators a deletion is still failing while it is being retried. Its key
 * is separate from the give-up alert's, so neither hides the other, and is
 * shared by an organization's deletions, so an outage sends one email an hour.
 * Like the give-up email, it carries no account, workspace, event or delivery id
 */
const surfaceFailingDeletion = (
  deps: DeliveryDeps,
  details: {
    subscriptionName: string;
    organizationId: string;
    eventType: string;
    attempts: number;
    httpStatus: number | null;
    errorClass: DeliveryErrorClass;
    error: string;
  },
): void => {
  const name = alertName(details.subscriptionName);

  void (deps.alert ?? opsAlert)({
    key: `deletion-delivery-failing:${details.organizationId}`,
    subject: `Vortex is still failing to deliver a deletion to ${name}`,
    lines: [
      `Vortex has tried to deliver ${details.eventType} for about 20 minutes (${details.attempts} attempts): ${details.error} (${details.errorClass}). The receiver may still hold data it should have deleted.`,
      ...(details.httpStatus === 401
        ? [
            "HTTP 401 usually means the receiver's webhook secret does not match the subscription's.",
          ]
        : []),
      "Vortex keeps retrying, so a fix within the retry period needs no redelivery. Another email follows if it gives up.",
      "Other deletions that start failing within the hour, to this or any other receiver, are not emailed.",
    ],
  });
};

/**
 * Report a delivery that will not be attempted again. The operator alert is
 * keyed by subscription, so a receiver that keeps failing sends one email an
 * hour, not one per event; it is sent in the background and never throws.
 * Deletions share one key per subscribing organization, since an outage on
 * Vortex's own side parks one for every product at once, and a tenant's own
 * event of the same type must not use up the platform's email. Their email names
 * the subscription but no account, workspace, event or delivery id
 */
const surfaceFinalFailure = (
  deps: DeliveryDeps,
  details: {
    deliveryId: string;
    subscriptionId: string;
    subscriptionName?: string;
    organizationId: string;
    eventId: string;
    eventType: string;
    attempts: number;
    httpStatus: number | null;
    errorClass: DeliveryErrorClass;
    error: string;
  },
): void => {
  logger.error("Subscription delivery dead-lettered", details);
  Sentry.captureMessage("Subscription delivery dead-lettered", {
    level: "error",
    // One issue per subscription, so a recurring receiver failure alerts
    fingerprint: ["subscription-delivery-dlq", details.subscriptionId],
    tags: {
      subscriptionId: details.subscriptionId,
      eventType: details.eventType,
      errorClass: details.errorClass,
    },
    extra: {
      deliveryId: details.deliveryId,
      eventId: details.eventId,
      attempts: details.attempts,
      httpStatus: details.httpStatus,
    },
  });

  const name = alertName(details.subscriptionName ?? details.subscriptionId);
  const attempts = `${details.attempts} attempt${details.attempts === 1 ? "" : "s"}`;

  if (DELETION_EVENT_TYPES.has(details.eventType)) {
    void (deps.alert ?? opsAlert)({
      key: `deletion-delivery-dlq:${details.organizationId}`,
      subject: `Vortex gave up delivering a deletion to ${name}`,
      lines: [
        `Vortex stopped retrying ${details.eventType} after ${attempts}: ${details.error} (${details.errorClass}). The receiver may still hold data it should have deleted.`,
        "Fix the receiver, then redeliver every parked deletion (subscription_delivery rows with status dlq) through POST /internal/subscriptions/:id/redeliver.",
        "Other deletions parked within the hour, to this or any other receiver, are not emailed.",
      ],
    });
    return;
  }

  void (deps.alert ?? opsAlert)({
    key: `delivery-dlq:${details.subscriptionId}`,
    subject: `Vortex gave up delivering ${details.eventType} to ${name}`,
    lines: [
      `Vortex stopped retrying a delivery after ${attempts}: ${details.error} (${details.errorClass}). The receiver never got this event.`,
      "Further give-ups for this subscription within the hour are not emailed; the subscription's deliveries list them all.",
      "",
      `Subscription: ${name} (${details.subscriptionId})`,
      `Workspace: ${details.organizationId}`,
      `Event: ${details.eventType} ${details.eventId}`,
      `Delivery: ${details.deliveryId}`,
      `HTTP status: ${details.httpStatus ?? "none"}`,
    ],
  });
};

/** Run a store write, logging (never swallowing) a failure */
const recordSafely = async (
  what: string,
  context: Record<string, unknown>,
  write: () => Promise<unknown>,
): Promise<void> => {
  try {
    const written = await write();
    if (written === false) {
      logger.warn(`Skipped stale subscription ${what} update`, context);
    }
  } catch (err) {
    logger.error(`Failed to record subscription ${what}`, {
      ...context,
      error: errorSummary(err),
    });
  }
};

/**
 * Attempt a recorded delivery once and advance its state: delivered, retry
 * scheduled, or dead-lettered
 */
const runAttempt = async (
  deps: DeliveryDeps,
  delivery: DeliveryRecord,
  subscription: EventSubscription,
  source: { snapshot: DeliveryEventSnapshot } | { body: string },
): Promise<void> => {
  const attempt = delivery.attempts + 1;
  const result = await attemptDelivery(
    deps,
    delivery,
    subscription,
    source,
    attempt,
  );
  const context = {
    deliveryId: delivery.id,
    subscriptionId: subscription.id,
    eventId: delivery.eventId,
    eventType: delivery.eventType,
    attempt,
  };

  await recordSafely("delivery attempt", context, () =>
    deps.store.recordAttempt({
      deliveryId: delivery.id,
      subscriptionId: subscription.id,
      organizationId: delivery.organizationId,
      attempt,
      outcome: result.outcome,
      httpStatus: result.httpStatus,
      errorClass: result.outcome === "failed" ? result.errorClass : null,
      error: result.outcome === "failed" ? result.error : null,
      durationMs: result.durationMs,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
    }),
  );

  if (result.outcome === "succeeded") {
    await recordSafely("delivery", context, () =>
      deps.store.updateDelivery(delivery.id, delivery.attempts, {
        status: "delivered",
        attempts: attempt,
        httpStatus: result.httpStatus,
        errorClass: null,
        error: null,
        lastAttemptAt: result.finishedAt,
        nextRetryAt: null,
        completedAt: result.finishedAt,
      }),
    );
    logger.info("Subscription delivery succeeded", {
      ...context,
      httpStatus: result.httpStatus,
    });
    return;
  }

  const final =
    PERMANENT_ERROR_CLASSES.has(result.errorClass) ||
    attempt >= maxAttemptsFor(subscription, delivery.eventType);

  if (final) {
    await recordSafely("delivery", context, () =>
      deps.store.updateDelivery(delivery.id, delivery.attempts, {
        status: "dlq",
        attempts: attempt,
        httpStatus: result.httpStatus,
        errorClass: result.errorClass,
        error: result.error,
        lastAttemptAt: result.finishedAt,
        nextRetryAt: null,
        completedAt: result.finishedAt,
      }),
    );
    surfaceFinalFailure(deps, {
      deliveryId: delivery.id,
      subscriptionId: subscription.id,
      subscriptionName: subscription.name,
      organizationId: delivery.organizationId,
      eventId: delivery.eventId,
      eventType: delivery.eventType,
      attempts: attempt,
      httpStatus: result.httpStatus,
      errorClass: result.errorClass,
      error: result.error,
    });
    return;
  }

  const delayMs = backoffDelayMs(attempt, subscription, deps.random);
  const nextRetryAt = new Date(deps.now().getTime() + delayMs).toISOString();
  await recordSafely("delivery", context, () =>
    deps.store.updateDelivery(delivery.id, delivery.attempts, {
      status: "queued",
      attempts: attempt,
      httpStatus: result.httpStatus,
      errorClass: result.errorClass,
      error: result.error,
      lastAttemptAt: result.finishedAt,
      nextRetryAt,
    }),
  );
  logger.warn("Subscription delivery failed, retry scheduled", {
    ...context,
    httpStatus: result.httpStatus,
    errorClass: result.errorClass,
    nextRetryAt,
  });

  if (
    DELETION_EVENT_TYPES.has(delivery.eventType) &&
    isFirstLateAttempt(attempt, subscription)
  )
    surfaceFailingDeletion(deps, {
      subscriptionName: subscription.name,
      organizationId: delivery.organizationId,
      eventType: delivery.eventType,
      attempts: attempt,
      httpStatus: result.httpStatus,
      errorClass: result.errorClass,
      error: result.error,
    });
};

/** Drizzle-backed store */
const createDbStore = (): DeliveryStore => ({
  createDelivery: async (values) => {
    const db = getDb();
    // The router holds the event's dedup claim while recording, so no other
    // worker records the same event concurrently
    const [existing] = await db
      .select({ id: subscriptionDeliveryTable.id })
      .from(subscriptionDeliveryTable)
      .where(
        and(
          eq(subscriptionDeliveryTable.subscriptionId, values.subscriptionId),
          eq(subscriptionDeliveryTable.eventId, values.eventId),
        ),
      )
      .limit(1);
    if (existing) return null;

    const [row] = await db
      .insert(subscriptionDeliveryTable)
      .values({ ...values, status: "queued", attempts: 0 })
      .returning({ id: subscriptionDeliveryTable.id });
    if (!row) throw new Error("Delivery insert returned no row");
    return row;
  },
  recordAttempt: async (values) => {
    await getDb().insert(subscriptionDeliveryAttemptTable).values(values);
  },
  updateDelivery: async (id, expectedAttempts, patch) => {
    const updated = await getDb()
      .update(subscriptionDeliveryTable)
      .set(patch)
      .where(
        and(
          eq(subscriptionDeliveryTable.id, id),
          inArray(subscriptionDeliveryTable.status, [...QUEUED_STATUSES]),
          eq(subscriptionDeliveryTable.attempts, expectedAttempts),
        ),
      )
      .returning({ id: subscriptionDeliveryTable.id });
    return updated.length > 0;
  },
  claimDue: async (now, leaseUntil, limit) => {
    const db = getDb();
    // One statement claims the batch: the subquery row-locks due rows
    // (skipping rows another poller holds) and the update pushes them past
    // `now`, so concurrent pollers never claim the same delivery
    const due = db
      .select({ id: subscriptionDeliveryTable.id })
      .from(subscriptionDeliveryTable)
      .where(
        and(
          inArray(subscriptionDeliveryTable.status, [...QUEUED_STATUSES]),
          lte(subscriptionDeliveryTable.nextRetryAt, now.toISOString()),
        ),
      )
      .orderBy(asc(subscriptionDeliveryTable.nextRetryAt))
      .limit(limit)
      .for("update", { skipLocked: true });

    return db
      .update(subscriptionDeliveryTable)
      .set({ nextRetryAt: leaseUntil.toISOString() })
      .where(inArray(subscriptionDeliveryTable.id, due))
      .returning({
        id: subscriptionDeliveryTable.id,
        subscriptionId: subscriptionDeliveryTable.subscriptionId,
        eventId: subscriptionDeliveryTable.eventId,
        eventType: subscriptionDeliveryTable.eventType,
        organizationId: subscriptionDeliveryTable.organizationId,
        attempts: subscriptionDeliveryTable.attempts,
        event: subscriptionDeliveryTable.event,
        payload: subscriptionDeliveryTable.payload,
      });
  },
  getSubscription: async (id) => {
    const [subscription] = await getDb()
      .select()
      .from(eventSubscriptionTable)
      .where(eq(eventSubscriptionTable.id, id))
      .limit(1);
    return subscription;
  },
});

let defaultDeps: DeliveryDeps | undefined;

const getDefaultDeps = (): DeliveryDeps => {
  defaultDeps ??= {
    store: createDbStore(),
    send: guardedFetch,
    now: () => new Date(),
    random: Math.random,
  };
  return defaultDeps;
};

/** Raised when one or more subscription deliveries could not be recorded */
export class DeliveryRecordError extends Error {
  readonly failed: number;
  /** First attempts of the deliveries that were recorded; never rejects */
  readonly attempts: Promise<void>;

  constructor(failed: number, total: number, attempts: Promise<void>) {
    super(`Failed to record ${failed} of ${total} subscription deliveries`);
    this.name = "DeliveryRecordError";
    this.failed = failed;
    this.attempts = attempts;
  }
}

/**
 * Record a delivery row for every matching subscription, then start each
 * first attempt in the background.
 *
 * Resolves once every row is recorded, before any HTTP attempt settles, so the
 * router can mark the event processed only after its deliveries are durable.
 * The returned `attempts` promise settles when the first attempts finish and
 * never rejects. A row whose attempt is interrupted is still picked up by the
 * retry poller once its lease expires.
 *
 * Throws {@link DeliveryRecordError} when any row cannot be recorded, so the
 * caller fails the event and it is retried as a whole instead of being sent
 * untracked. Rows that were recorded are still attempted, and a retry skips
 * subscriptions that already have a row for the event, so each subscription
 * gets one delivery per event
 */
const queueSubscriptionDeliveries = async (
  event: OmniEvent,
  subscriptions: EventSubscription[],
  deps: DeliveryDeps = getDefaultDeps(),
): Promise<{ attempts: Promise<void> }> => {
  const snapshot = toEventSnapshot(event);
  const leaseUntil = new Date(deps.now().getTime() + CLAIM_LEASE_MS);

  const recorded = await Promise.allSettled(
    subscriptions.map((subscription) =>
      deps.store.createDelivery({
        subscriptionId: subscription.id,
        eventId: event.id,
        eventType: event.type,
        organizationId: event.organizationId,
        event: snapshot,
        nextRetryAt: leaseUntil.toISOString(),
      }),
    ),
  );

  const queued: {
    delivery: DeliveryRecord;
    subscription: EventSubscription;
  }[] = [];
  let failed = 0;

  recorded.forEach((result, i) => {
    const subscription = subscriptions[i];
    if (!subscription) return;

    if (result.status === "rejected") {
      failed += 1;
      logger.error("Failed to record subscription delivery", {
        subscriptionId: subscription.id,
        eventId: event.id,
        eventType: event.type,
        error: errorSummary(result.reason),
      });
      return;
    }

    // Already recorded by an earlier run of this event; that row is retried
    // by the poller, so it is neither recorded nor attempted again
    if (!result.value) {
      logger.debug("Subscription delivery already recorded", {
        subscriptionId: subscription.id,
        eventId: event.id,
      });
      return;
    }

    queued.push({
      subscription,
      delivery: {
        id: result.value.id,
        subscriptionId: subscription.id,
        eventId: event.id,
        eventType: event.type,
        organizationId: event.organizationId,
        attempts: 0,
        event: snapshot,
        payload: null,
      },
    });
  });

  const attempts = Promise.allSettled(
    queued.map(({ delivery, subscription }) =>
      runAttempt(deps, delivery, subscription, { snapshot }),
    ),
  ).then((results) => {
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        logger.error("Subscription delivery crashed", {
          subscriptionId: queued[i]?.subscription.id,
          eventId: event.id,
          eventType: event.type,
          error: errorSummary(result.reason),
        });
      }
    });
  });

  if (failed > 0) {
    throw new DeliveryRecordError(failed, subscriptions.length, attempts);
  }

  return { attempts };
};

/**
 * Deliver an event to all matching subscriptions and wait for the first
 * attempts to settle. Throws {@link DeliveryRecordError} like
 * {@link queueSubscriptionDeliveries}
 */
const deliverToSubscriptions = async (
  event: OmniEvent,
  subscriptions: EventSubscription[],
  deps: DeliveryDeps = getDefaultDeps(),
): Promise<void> => {
  const { attempts } = await queueSubscriptionDeliveries(
    event,
    subscriptions,
    deps,
  );
  await attempts;
};

/**
 * One retry-poller pass: claim due deliveries (retries and queued
 * redeliveries) and attempt each once
 */
const processDueDeliveries = async (
  deps: DeliveryDeps = getDefaultDeps(),
): Promise<number> => {
  const now = deps.now();
  const claimed = await deps.store.claimDue(
    now,
    new Date(now.getTime() + CLAIM_LEASE_MS),
    POLL_BATCH_SIZE,
  );

  await Promise.allSettled(
    claimed.map(async (delivery) => {
      const context = {
        deliveryId: delivery.id,
        subscriptionId: delivery.subscriptionId,
        eventId: delivery.eventId,
        eventType: delivery.eventType,
      };
      try {
        const subscription = await deps.store.getSubscription(
          delivery.subscriptionId,
        );

        const orgMismatch =
          !!subscription &&
          subscription.organizationId !== delivery.organizationId;
        if (!subscription?.enabled || orgMismatch) {
          await recordSafely("delivery", context, () =>
            deps.store.updateDelivery(delivery.id, delivery.attempts, {
              status: "failed",
              errorClass: "unavailable",
              error: orgMismatch
                ? "Subscription belongs to another organization"
                : "Subscription disabled or deleted",
              nextRetryAt: null,
              completedAt: deps.now().toISOString(),
            }),
          );
          if (orgMismatch) {
            // Never expected: a delivery must not cross organizations
            logger.error(
              "Subscription delivery abandoned, organization mismatch",
              context,
            );
          } else {
            logger.warn(
              "Subscription delivery abandoned, subscription disabled or deleted",
              context,
            );
          }
          return;
        }

        const snapshot = parseSnapshot(delivery.event);
        if (snapshot) {
          await runAttempt(deps, delivery, subscription, { snapshot });
        } else if (
          delivery.payload !== null &&
          delivery.payload !== undefined
        ) {
          // Legacy row from before event snapshots: resend its stored body
          await runAttempt(deps, delivery, subscription, {
            body: JSON.stringify(delivery.payload),
          });
        } else {
          await recordSafely("delivery", context, () =>
            deps.store.updateDelivery(delivery.id, delivery.attempts, {
              status: "dlq",
              errorClass: "payload",
              error: "Delivery has no event to send",
              nextRetryAt: null,
              completedAt: deps.now().toISOString(),
            }),
          );
          surfaceFinalFailure(deps, {
            ...context,
            subscriptionName: subscription.name,
            organizationId: delivery.organizationId,
            attempts: delivery.attempts,
            httpStatus: null,
            errorClass: "payload",
            error: "Delivery has no event to send",
          });
        }
      } catch (err) {
        logger.error("Subscription delivery retry crashed", {
          ...context,
          error: errorSummary(err),
        });
      }
    }),
  );

  return claimed.length;
};

/**
 * Retry poller that processes pending deliveries whose retry time has
 * arrived. Passes never overlap within a process; across processes the
 * atomic claim keeps each delivery with one poller
 */
const startRetryPoller = (): ReturnType<typeof setInterval> => {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processDueDeliveries();
    } catch (err) {
      logger.error("Subscription retry poller error", {
        error: errorSummary(err),
      });
    } finally {
      running = false;
    }
  }, POLL_INTERVAL_MS);
};

export {
  deliverToSubscriptions,
  processDueDeliveries,
  queueSubscriptionDeliveries,
  startRetryPoller,
};
