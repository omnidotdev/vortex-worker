/**
 * Built-in Email Plugin
 *
 * Sends emails via Herald. The worker's Herald key is Omni's own platform key,
 * whose verified domains include Omni's protected sending domains, so only
 * platform-org system workflows send with it, through the notification
 * provider. Every other workspace's email goes out as that workspace, through
 * Herald's per-workspace route with the worker's workflow email key, so Herald
 * applies the workspace's own verified domains, limits, scanning,
 * suppressions, and suspension. Without that key a tenant's email fails closed
 */

import { createHash } from "node:crypto";

import { createNotificationProvider } from "@omnidotdev/providers";

import { escapeHtml, hasLineBreak, toHeaderLine } from "lib/emailSafety";
import { isPlatformOrg } from "lib/platformOrg";

import type { NotificationProvider } from "@omnidotdev/providers";
import type { PluginCallResult, PluginContext } from "../types";
import type { BuiltinPlugin } from "./types";

/** Default sender address */
const DEFAULT_FROM = "Omni <noreply@send.omni.dev>";

/** Module-level singleton notification provider */
let provider: NotificationProvider | null = null;
/** Env signature the cached provider was built from */
let providerKey: string | null = null;

/**
 * Get the notification provider.
 *
 * Builds a Herald provider when `HERALD_API_URL` and `HERALD_API_KEY` are set,
 * otherwise a noop provider that logs and returns success. Cached as a
 * module-level singleton keyed on the resolved env so the same instance is
 * reused across calls.
 */
const getProvider = (): NotificationProvider => {
  const apiUrl = process.env.HERALD_API_URL;
  const apiKey = process.env.HERALD_API_KEY;
  const key = `${apiUrl ?? ""}|${apiKey ?? ""}`;

  if (provider && providerKey === key) {
    return provider;
  }

  if (apiUrl && apiKey) {
    provider = createNotificationProvider({
      provider: "herald",
      apiKey,
      apiUrl,
      defaultFrom:
        process.env.HERALD_SENDER_EMAIL_ADDRESS ??
        process.env.SENDER_EMAIL_ADDRESS ??
        DEFAULT_FROM,
    });
  } else {
    provider = createNotificationProvider({});
  }

  providerKey = key;

  return provider;
};

/**
 * The step error for a tenant workflow's email while the worker cannot send as
 * the workspace. It names what the workspace needs, never the worker's own
 * sender or configuration
 */
export const TENANT_EMAIL_UNAVAILABLE =
  "Email from workflows sends from your workspace's own verified sending domain in Herald, which is not available right now";

/**
 * Statuses Herald answers for a message that left Herald: just queued or
 * scheduled, or a replay of one an earlier attempt already sent. Anything else,
 * such as a replayed `failed` message from a Herald outage, is not a send
 */
const SENT_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "scheduled",
  "delivered",
  "bounced",
  "complained",
]);

/** How long one call to Herald's workspace route may take */
const WORKSPACE_SEND_TIMEOUT_MS = 15_000;

/**
 * Waits between attempts at one workspace message, so a send gets at most two
 * retries. Mutable so tests can retry without waiting
 */
export const workspaceSendRetry: { delaysMs: readonly number[] } = {
  delaysMs: [1000, 3000],
};

/**
 * Herald's per-workspace send route config: `HERALD_API_URL` and the worker's
 * `HERALD_WORKFLOW_EMAIL_KEY`, which authorizes that route and nothing else.
 * Null while either is unset
 */
const workspaceSendConfig = (): { apiUrl: string; key: string } | null => {
  const apiUrl = process.env.HERALD_API_URL?.trim().replace(/\/+$/, "");
  const key = process.env.HERALD_WORKFLOW_EMAIL_KEY?.trim();

  return apiUrl && key ? { apiUrl, key } : null;
};

/** A bare address from `Name <address>` or `address` */
const toBareEmail = (address: string): string =>
  (/<([^<>]+)>\s*$/.exec(address)?.[1] ?? address).trim();

/** One email, already validated, to send as a workspace */
type WorkspaceMessage = {
  to: string[];
  cc?: string[];
  bcc?: string[];
  from?: string;
  replyTo?: string;
  subject: string;
  body: string;
  html: boolean;
};

/**
 * Statuses worth another attempt: Herald or its engine was unavailable, or the
 * same send was still being handed to the engine
 */
const isRetryableStatus = (status: number): boolean =>
  status >= 500 || status === 409;

/**
 * Post one message to Herald's workspace route, retrying a Herald 5xx, a
 * `409 send_in_progress`, a network error, or a timeout up to
 * `workspaceSendRetry.delaysMs.length` times under the same body and so the
 * same idempotency key (a message without one is never retried), which Herald keeps or releases so a retry never sends
 * twice. Every answer, first or retried, is judged alike: only a 2xx whose
 * status shows the message left Herald is a send
 */
const postWorkspaceMessage = async (
  url: string,
  key: string,
  body: Record<string, unknown>,
): Promise<{ sent: true; id?: string } | { sent: false; error: string }> => {
  // Only a keyed message is retried: without the key Herald cannot tell a
  // retry from a new message, so a retry could send it twice
  const delaysMs = body.idempotencyKey ? workspaceSendRetry.delaysMs : [];
  let lastError = "Herald could not be reached";

  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (attempt > 0)
      await new Promise((resolve) =>
        setTimeout(resolve, delaysMs[attempt - 1]),
      );

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(WORKSPACE_SEND_TIMEOUT_MS),
      });
    } catch (error) {
      // Unreachable or too slow: Herald may still have taken the message, so
      // the retry asks again under the same key rather than assuming either way
      lastError = `Herald could not be reached: ${
        error instanceof Error ? error.message : String(error)
      }`;
      continue;
    }

    const answer = (await response.json().catch(() => ({}))) as {
      id?: string | null;
      status?: string;
      error?: string;
    };

    if (!response.ok) {
      lastError = `Herald responded ${response.status}${answer.error ? `: ${answer.error}` : ""}`;
      if (isRetryableStatus(response.status)) continue;

      return { sent: false, error: lastError };
    }

    // A 2xx only means Herald answered: a replayed message that never went
    // out (`failed`) or an answer with no status is a failed send, never a
    // success, and asking again would only replay the same answer
    if (!answer.status || !SENT_STATUSES.has(answer.status))
      return {
        sent: false,
        error: `Herald did not send the message (status ${answer.status ?? "missing"})`,
      };

    return { sent: true, ...(answer.id ? { id: answer.id } : {}) };
  }

  return { sent: false, error: lastError };
};

/**
 * Send an email as a workspace through Herald's
 * `POST /internal/organizations/:organizationId/messages`, one message per
 * recipient with copies on the first only. Each message carries an
 * idempotency key from the run, the step, and the message itself, so a retried
 * step never sends the same message twice, while a loop that runs the step
 * again with another recipient or body still sends. Each message gets a short
 * bounded retry on a Herald outage (see `postWorkspaceMessage`).
 * A refusal reads `Herald responded <status>: <reason>`, the same shape the
 * fallback sender check reads
 */
const sendAsWorkspace = async (
  { apiUrl, key }: { apiUrl: string; key: string },
  organizationId: string,
  message: WorkspaceMessage,
  context: PluginContext | undefined,
): Promise<{ success: boolean; messageId?: string; error?: string }> => {
  const url = `${apiUrl}/internal/organizations/${encodeURIComponent(organizationId)}/messages`;
  // A plain-text body is shown as text, never read as markup
  const html = message.html
    ? message.body
    : escapeHtml(message.body).replace(/\r?\n/g, "<br>");

  let messageId: string | undefined;
  for (const [index, recipient] of message.to.entries()) {
    const payload = {
      to: toBareEmail(recipient),
      ...(message.from ? { from: message.from } : {}),
      subject: message.subject,
      html,
      ...(message.html ? {} : { text: message.body }),
      ...(message.replyTo ? { replyTo: toBareEmail(message.replyTo) } : {}),
      ...(index === 0 && message.cc?.length
        ? { cc: message.cc.map(toBareEmail) }
        : {}),
      ...(index === 0 && message.bcc?.length
        ? { bcc: message.bcc.map(toBareEmail) }
        : {}),
    };
    const idempotencyKey =
      context?.runId && context.stepId
        ? `vortex:${createHash("sha256")
            .update(JSON.stringify([context.runId, context.stepId, payload]))
            .digest("hex")}`
        : undefined;

    const outcome = await postWorkspaceMessage(url, key, {
      ...payload,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    if (!outcome.sent) return { success: false, error: outcome.error };

    messageId = outcome.id;
  }

  return { success: true, messageId };
};

/** Email send input */
type EmailSendInput = {
  /** Recipient email address(es) */
  to: string | string[];
  /** CC recipients */
  cc?: string | string[];
  /** BCC recipients */
  bcc?: string | string[];
  /** Email subject */
  subject: string;
  /** Email body content */
  body: string;
  /** Content type: text or html (default: text) */
  contentType?: "text" | "html";
  /** Sender address override */
  from?: string;
  /** Reply-to address */
  replyTo?: string;
  /** Files to attach; not supported, so a step that sets any fails */
  attachments?: unknown[];
};

/**
 * Send an email.
 */
const sendEmail = async (
  inputs: Record<string, unknown>,
  context?: PluginContext,
): Promise<PluginCallResult> => {
  const startTime = performance.now();

  // The platform key sends only for the platform org, however the handler is
  // reached. Any other org sends as itself, from the run's org and never the
  // step's inputs, and a run with no org fails closed
  const organizationId = context?.organizationId;
  const platform = isPlatformOrg(organizationId);
  const workspaceSend = platform ? null : workspaceSendConfig();
  if (!platform && (!organizationId || !workspaceSend)) {
    return {
      success: false,
      error: TENANT_EMAIL_UNAVAILABLE,
      durationMs: performance.now() - startTime,
    };
  }

  try {
    const {
      to,
      cc,
      bcc,
      subject: rawSubject,
      body,
      contentType = "text",
      from,
      replyTo,
      attachments,
    } = inputs as unknown as EmailSendInput;

    // A line break in a header-bound value could start a new header (e.g. a
    // Bcc), so a subject is flattened to one line and an address is refused
    const subject =
      typeof rawSubject === "string" ? toHeaderLine(rawSubject) : rawSubject;

    if ([to, cc, bcc, from, replyTo].some(hasLineBreak)) {
      return {
        success: false,
        error: "Email addresses cannot contain line breaks",
        durationMs: performance.now() - startTime,
      };
    }

    if (!to || (Array.isArray(to) && to.length === 0)) {
      return {
        success: false,
        error: "Recipient (to) is required",
        durationMs: performance.now() - startTime,
      };
    }

    // Attachments are never sent, so a step with any fails rather than send
    // the email without them
    if (Array.isArray(attachments) && attachments.length > 0) {
      return {
        success: false,
        error: "Email steps cannot send attachments",
        durationMs: performance.now() - startTime,
      };
    }

    if (!subject) {
      return {
        success: false,
        error: "Subject is required",
        durationMs: performance.now() - startTime,
      };
    }

    if (!body) {
      return {
        success: false,
        error: "Body is required",
        durationMs: performance.now() - startTime,
      };
    }

    // Normalize recipients to arrays
    const toList = Array.isArray(to) ? to : [to];
    const ccList = cc ? (Array.isArray(cc) ? cc : [cc]) : undefined;
    const bccList = bcc ? (Array.isArray(bcc) ? bcc : [bcc]) : undefined;

    const message = {
      to: toList,
      subject,
      body,
      html: contentType === "html",
      ...(from && { from }),
      ...(replyTo && { replyTo }),
      ...(ccList && { cc: ccList }),
      ...(bccList && { bcc: bccList }),
    };

    const result =
      workspaceSend && organizationId
        ? await sendAsWorkspace(workspaceSend, organizationId, message, context)
        : await getProvider().sendEmail(message);

    if (!result.success) {
      return {
        success: false,
        error: result.error,
        durationMs: performance.now() - startTime,
      };
    }

    return {
      success: true,
      output: {
        sent: result.success,
        recipients: toList.length,
        messageId: result.messageId,
      },
      durationMs: performance.now() - startTime,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: performance.now() - startTime,
    };
  }
};

/**
 * Email built-in plugin definition.
 */
export const emailPlugin: BuiltinPlugin = {
  id: "builtin:email",
  name: "Email",
  description: "Send emails via Herald",
  actions: {
    send: {
      name: "send",
      description: "Send an email",
      handler: sendEmail,
    },
  },
};
