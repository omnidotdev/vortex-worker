/**
 * Entitlement resolution that never fails open to unlimited.
 *
 * Mirrors vortex-api `lib/entitlements/resolve.ts` so the worker resolves plan
 * limits exactly as the API does
 *
 * Reads a workspace's entitlements through `getEntitlementsResult` so the three
 * outcomes are handled distinctly:
 *  - `success`: the workspace's real plan (remembered as the last known good)
 *  - `not_found`: no billing account yet, which is legitimately the free tier
 *  - `unavailable`: Aether is down or erroring, so the last known good
 *    entitlements are used, falling back to the free tier when none are known
 *
 * A limit is only unlimited when the plan explicitly says so (`-1` or
 * `unlimited`). A missing, empty, or unparseable value resolves to the tier
 * default instead, so a malformed entitlement can never lift a cap
 */

import type {
  BillingProvider,
  EntitlementsResponse,
} from "@omnidotdev/providers/billing";

/** Sentinel for an uncapped limit */
export const UNLIMITED = -1;

/** Known plan tiers (anything else resolves to `free`) */
const TIERS = ["free", "starter", "pro", "team", "enterprise"] as const;

export type Tier = (typeof TIERS)[number];

/** Per-feature, per-tier fallback limits */
export type DefaultLimits = Record<string, Partial<Record<Tier, number>>>;

/** Upper bound on remembered workspaces so the map cannot grow without bound */
const MAX_REMEMBERED = 10_000;

/**
 * Parse a raw entitlement value into a numeric limit.
 *
 * Aether returns entitlement values as raw JSON, so a limit arrives as a
 * number (`-1`, `250000`) even though the shared billing type declares a
 * string; both shapes are accepted, plus booleans and the `unlimited`
 * sentinel. Returns `null` when the value is absent or unparseable so the
 * caller falls back to the tier default rather than treating garbage as
 * unlimited
 */
export const parseLimitValue = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return limitFromNumber(value);
  if (typeof value !== "string") return null;

  const normalized = value.trim().toLowerCase();

  if (normalized === "") return null;
  if (normalized === "unlimited") return UNLIMITED;
  if (normalized === "true") return 1;
  if (normalized === "false") return 0;

  return limitFromNumber(Number(normalized));
};

/** A numeric limit: `-1` is unlimited, any other negative or non-finite is invalid */
const limitFromNumber = (num: number): number | null => {
  if (!Number.isFinite(num)) return null;
  if (num === UNLIMITED) return UNLIMITED;
  if (num < 0) return null;

  return Math.floor(num);
};

/** Read the tier from an entitlements response, defaulting to `free` */
export const tierOf = (
  entitlements: EntitlementsResponse | null,
  appId: string,
): Tier => {
  // Typed as a string, but read defensively since Aether sends raw JSON
  const raw: unknown = entitlements?.entitlements.find(
    (e) => e.featureKey === `${appId}:tier` || e.featureKey === "tier",
  )?.value;

  return typeof raw === "string" && (TIERS as readonly string[]).includes(raw)
    ? (raw as Tier)
    : "free";
};

/**
 * Resolve the numeric limit for a feature.
 *
 * Order: the plan's explicit entitlement value, then the tier default, then
 * the free default. A feature with no default anywhere resolves to `0` so an
 * unknown key is closed rather than unlimited
 */
export const resolveLimit = (
  entitlements: EntitlementsResponse | null,
  featureKey: string,
  defaults: DefaultLimits,
  appId: string,
): number => {
  const explicit = parseLimitValue(
    entitlements?.entitlements.find((e) => e.featureKey === featureKey)?.value,
  );

  if (explicit !== null) return explicit;

  const tier = tierOf(entitlements, appId);

  return defaults[featureKey]?.[tier] ?? defaults[featureKey]?.free ?? 0;
};

/**
 * Build a resolver that fetches a workspace's entitlements with
 * not-found/unavailable semantics and a last-known-good memory.
 *
 * Returns `null` for "use the free tier"
 */
export const createEntitlementsResolver = ({
  billing,
  appId,
}: {
  billing: Pick<BillingProvider, "getEntitlementsResult">;
  appId: string;
}) => {
  const lastKnownGood = new Map<string, EntitlementsResponse>();

  const resolve = async (
    organizationId: string,
  ): Promise<EntitlementsResponse | null> => {
    let result: Awaited<ReturnType<BillingProvider["getEntitlementsResult"]>>;

    try {
      result = await billing.getEntitlementsResult(
        "organization",
        organizationId,
        appId,
      );
    } catch (err) {
      result = {
        status: "unavailable",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.status === "success") {
      // Re-insert so the map stays ordered by recency for eviction
      lastKnownGood.delete(organizationId);
      lastKnownGood.set(organizationId, result.data);

      if (lastKnownGood.size > MAX_REMEMBERED) {
        const oldest = lastKnownGood.keys().next().value;
        if (oldest !== undefined) lastKnownGood.delete(oldest);
      }

      return result.data;
    }

    // No billing account: the workspace is on the free tier
    if (result.status === "not_found") return null;

    // Billing unreachable: keep the last plan seen, else the free tier
    return lastKnownGood.get(organizationId) ?? null;
  };

  /** Drop the remembered entitlements for a workspace (plan changed) */
  const forget = (organizationId?: string) => {
    if (organizationId) lastKnownGood.delete(organizationId);
    else lastKnownGood.clear();
  };

  return { resolve, forget };
};
