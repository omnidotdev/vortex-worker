/**
 * Operator alerts by email, through Herald.
 *
 * A broken partner event path (a subscription delivery Vortex gave up on)
 * used to show up only as a log line, and a Sentry event that never left the
 * worker because no DSN is configured. This sends Omni's operators one email
 * through Herald, the same sender as the other ops alerts (the R2 spend
 * check, the cluster monitors), so it is never silent. Herald is self-hosted,
 * so an alert costs nothing per send and adds no sub-processor.
 *
 * Each alert key is sent at most once per `minIntervalMs` (an hour):
 *
 * - In process, a key is skipped until its interval has passed since the last
 *   send, so a relay tick never sends it again
 * - Across replicas, every send carries a Herald idempotency key naming the
 *   alert and the clock hour, so a second replica alerting in the same hour is
 *   answered with the first replica's message instead of sending another
 *
 * A failed send is logged and tried again after `retryAfterMs`, never thrown
 */

import logger from "lib/logger";

const HOUR_MS = 60 * 60_000;

/** Wait before trying again after a send Herald did not accept */
const RETRY_AFTER_MS = 5 * 60_000;

const SEND_TIMEOUT_MS = 15_000;

export interface OpsAlertConfig {
  /** Herald base URL */
  apiUrl?: string;
  /** Herald API key with `sending` permission on the sender's domain */
  apiKey?: string;
  /** Operator inbox */
  to?: string;
  /** Sender address on a domain the key's tenant has verified */
  from?: string;
}

export interface OpsAlert {
  /** Stable name of what is wrong; one email per key per interval */
  key: string;
  subject: string;
  /** Body lines, plain text */
  lines: string[];
}

export type OpsAlertOutcome = "sent" | "throttled" | "disabled" | "failed";

export interface OpsAlerterDeps {
  /** Prefixes every idempotency key, so services sharing a tenant never collide */
  service: string;
  config: OpsAlertConfig;
  fetch?: typeof fetch;
  now?: () => Date;
  minIntervalMs?: number;
  retryAfterMs?: number;
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** The clock hour an alert falls in, so replicas agree on its idempotency key */
const hourOf = (date: Date) => date.toISOString().slice(0, 13);

/** Build an alerter with its own throttle. Never throws */
export const createOpsAlerter = ({
  service,
  config,
  fetch: send = fetch,
  now = () => new Date(),
  minIntervalMs = HOUR_MS,
  retryAfterMs = RETRY_AFTER_MS,
}: OpsAlerterDeps) => {
  /** When each key may be sent again */
  const nextAllowed = new Map<string, number>();

  const apiUrl = config.apiUrl?.trim().replace(/\/+$/, "");
  const apiKey = config.apiKey?.trim();
  const to = config.to?.trim();
  const from = config.from?.trim();
  const enabled = !!(apiUrl && apiKey && to && from);

  return async (alert: OpsAlert): Promise<OpsAlertOutcome> => {
    if (!enabled) return "disabled";

    const at = now();
    if ((nextAllowed.get(alert.key) ?? 0) > at.getTime()) return "throttled";

    // Claimed before the request, so concurrent callers never both send
    nextAllowed.set(alert.key, at.getTime() + minIntervalMs);

    try {
      const response = await send(`${apiUrl}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          to,
          from,
          subject: alert.subject,
          text: alert.lines.join("\n"),
          html: `<p>${alert.lines.map(escapeHtml).join("<br>")}</p>`,
          idempotencyKey: `${service}:${alert.key}:${hourOf(at)}`,
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });

      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw new Error(`Herald answered ${response.status}`);

      logger.info("Operator alert sent", { key: alert.key });
      return "sent";
    } catch (error) {
      nextAllowed.set(alert.key, at.getTime() + retryAfterMs);
      logger.error("Operator alert could not be sent", {
        key: alert.key,
        error: error instanceof Error ? error.message : String(error),
      });
      return "failed";
    }
  };
};

/** The app's alerter, configured from the environment */
export const opsAlert = createOpsAlerter({
  service: "vortex-worker",
  config: {
    apiUrl: process.env.HERALD_API_URL,
    apiKey: process.env.HERALD_API_KEY,
    to: process.env.ALERT_EMAIL_TO,
    from: process.env.ALERT_EMAIL_FROM,
  },
});
