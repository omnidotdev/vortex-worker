/**
 * Outbound guard for connector (Activepieces piece) steps.
 *
 * Pieces make their own network calls with their own HTTP and database
 * clients, so the worker cannot pin their sockets. Before a piece runs, every
 * target a workflow can choose is vetted instead: any URL-valued input (any
 * scheme, e.g. `https://`, `postgres://`, `mongodb://`, `amqp://`) and any
 * host-like field (`host`, `hostname`, `server`, `endpoint`, `baseUrl`, ...),
 * in the step inputs and in the connection's custom auth fields. A target that
 * names or resolves to an internal address refuses the step.
 *
 * Residual: a piece's own client still follows its own redirects and does its
 * own DNS lookup at connect time, so this is a pre-flight check, not a pinned
 * connection like `guardedFetch`
 */

import { OutboundRequestBlockedError, assertSafeEndpoint } from "lib/ssrf";

import type { OutboundOptions } from "lib/ssrf";
import type { DecryptedCredentialValue } from "./types";

/** Field names whose string value is a host or endpoint to connect to */
const HOST_FIELD =
  /^(host|hostname|hostaddr|server|servers|endpoint|baseurl|url|uri|broker|brokers)$/i;

/** A whole string value that is a URL with a scheme */
const URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;

/** Values nested deeper than this are not walked */
const MAX_DEPTH = 6;

const collectTargets = (
  value: unknown,
  key: string | undefined,
  depth: number,
  out: Set<string>,
): void => {
  if (depth > MAX_DEPTH || value === null || value === undefined) return;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (URL_VALUE.test(trimmed)) {
      out.add(trimmed);
    } else if (key && HOST_FIELD.test(key) && /^[^\s@/]+$/.test(trimmed)) {
      out.add(trimmed);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) collectTargets(item, key, depth + 1, out);
    return;
  }

  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectTargets(v, k, depth + 1, out);
    }
  }
};

/**
 * Collect the network targets a connector step names in its inputs and
 * custom auth fields. Exported for tests
 */
export function collectConnectorTargets(
  inputs: Record<string, unknown>,
  auth?: DecryptedCredentialValue,
): string[] {
  const out = new Set<string>();
  collectTargets(inputs, undefined, 0, out);
  if (auth?.type === "custom_auth") {
    collectTargets(auth.fields, undefined, 0, out);
  }
  return [...out];
}

/**
 * Refuse a connector step whose inputs or connection name an internal
 * target. Throws `OutboundRequestBlockedError`
 */
export async function assertSafeConnectorTargets(
  inputs: Record<string, unknown>,
  auth: DecryptedCredentialValue | undefined,
  options: OutboundOptions = {},
): Promise<void> {
  for (const target of collectConnectorTargets(inputs, auth)) {
    try {
      await assertSafeEndpoint(target, options);
    } catch (error) {
      // A field the heuristic mistook for a host (or a host that does not
      // resolve yet) is left to the piece; only a positively internal target
      // refuses the step
      if (
        error instanceof OutboundRequestBlockedError &&
        error.reason !== "internal"
      ) {
        continue;
      }
      throw error;
    }
  }
}
