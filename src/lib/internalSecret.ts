import { createHash, timingSafeEqual } from "node:crypto";

/** Timing-safe secret comparison (hash both to fixed length to avoid length leak) */
function secretsMatch(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();

  return timingSafeEqual(hashA, hashB);
}

/**
 * Whether a key is the internal secret vortex-api calls the worker with. While
 * the secret is rotated, the value being retired (`INTERNAL_API_SECRET_PREVIOUS`)
 * is accepted too, so the API and worker can pick up the new value at different
 * times. Every configured value is compared, so the time taken does not reveal
 * which one matched
 * @param key - The presented key, without a `Bearer ` prefix
 * @param secrets - The accepted values (defaults to the worker env)
 */
export function isInternalSecret(
  key: string,
  secrets: ReadonlyArray<string | undefined> = [
    process.env.INTERNAL_API_SECRET,
    process.env.INTERNAL_API_SECRET_PREVIOUS,
  ],
): boolean {
  let matched = false;
  for (const secret of secrets) {
    if (secret && secretsMatch(key, secret)) matched = true;
  }
  return matched;
}
