import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";

/**
 * Whether a run belongs to the platform org, so it may act with the worker's
 * own platform credentials. Fails closed when either id is missing. The
 * organization id must come from the run (cross-checked against the workflow
 * row before execution), never from event or step data
 */
export const isPlatformOrg = (
  organizationId: string | undefined,
  platformOrgId: string | undefined = VORTEX_PLATFORM_ORG_ID,
): boolean =>
  !!organizationId && !!platformOrgId && organizationId === platformOrgId;
