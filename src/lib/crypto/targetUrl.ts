/**
 * Subscription target URL opening.
 *
 * vortex-api stores subscription target URLs sealed (AES-256-GCM under
 * `ENCRYPTION_KEY`, `enc:v1:` prefix): a target URL can itself be a
 * credential, since chat incoming webhooks embed their token in the path. The
 * delivery engine is the only reader that opens one, right before the
 * outbound request; it is never logged or stored opened
 */

import { decrypt } from "./encryption";

/**
 * Prefix of a sealed target, matching vortex-api `lib/subscriptions/targetUrl`.
 * A target URL is always http(s), so the prefix is unambiguous
 */
const SEALED_PREFIX = "enc:v1:";

/** Whether a stored target is sealed */
export const isSealedTargetUrl = (stored: string): boolean =>
  stored.startsWith(SEALED_PREFIX);

/**
 * Open a stored target for delivery. Plaintext values (subscriptions stored
 * before sealing, or without a key in development) pass through unchanged.
 * Throws when a sealed value cannot be decrypted (missing or mismatched key)
 */
export const openTargetUrl = (stored: string): string =>
  isSealedTargetUrl(stored)
    ? decrypt(stored.slice(SEALED_PREFIX.length))
    : stored;
