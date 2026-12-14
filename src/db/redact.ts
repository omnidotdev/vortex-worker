/**
 * Sensitive data redaction utility.
 * Masks sensitive values before storing in the database.
 */

import { VortexError } from "lib/errors";

const SENSITIVE_FIELD_PATTERNS = [
  /password/i,
  /secret/i,
  /token/i,
  /apikey/i,
  /api_key/i,
  /api-key/i,
  /^apiKey$/,
  /authorization/i,
  /credential/i,
  /private/i,
  /^key$/i,
  /accesskey/i,
  /access_key/i,
  /secretkey/i,
  /secret_key/i,
  /^accessToken$/,
  /^access_token$/,
  /^refreshToken$/,
  /^refresh_token$/,
  /bearer/i,
  /cookie/i,
  /session/i,
  /auth/i,
];

const SENSITIVE_VALUE_PATTERNS = [
  // Bearer tokens
  /^Bearer\s+.+$/i,
  // API keys with common prefixes
  /^sk[-_].+/i, // OpenAI, Stripe
  /^pk[-_].+/i, // Stripe public keys
  /^xoxb-.+/i, // Slack bot tokens
  /^xoxp-.+/i, // Slack user tokens
  /^ghp_.+/i, // GitHub personal access tokens
  /^gho_.+/i, // GitHub OAuth tokens
  /^ghu_.+/i, // GitHub user-to-server tokens
  /^ghs_.+/i, // GitHub server-to-server tokens
  /^ghr_.+/i, // GitHub refresh tokens
  /^glpat-.+/i, // GitLab personal access tokens
  /^AKIA.+/i, // AWS access keys
  /^eyJ[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+$/i, // JWTs
  /^whsec_.+/i, // Webhook signing secrets
  /^rk_.+/i, // Resend keys
  /^SG\..+/i, // SendGrid API keys
  /^AIza.+/i, // Google API keys
];

const REDACTED = "[REDACTED]";

/**
 * Check if a field name is sensitive.
 */
function isSensitiveField(fieldName: string): boolean {
  return SENSITIVE_FIELD_PATTERNS.some((pattern) => pattern.test(fieldName));
}

/**
 * Check if a value looks like a sensitive token/key.
 */
function isSensitiveValue(value: string): boolean {
  return SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Worker env var names whose values are credentials (`HERALD_API_KEY`,
 * `INTERNAL_API_SECRET`, `HATCHET_CLIENT_TOKEN`, `IGGY_PASSWORD`, ...) and
 * header lists that carry them (`OTEL_EXPORTER_OTLP_HEADERS`)
 */
const SECRET_ENV_NAME =
  /(?:^|_)(?:SECRET|KEY|TOKEN|PASSWORD|PASS|CREDENTIALS?)(?:_|$)|_HEADERS$/i;

/**
 * Shorter values are too likely to occur by chance to redact by value (every
 * production secret is generated well above this)
 */
const MIN_SECRET_LENGTH = 16;

/**
 * The credential values in an env: every secret-named var, each value in a
 * header list, and the password of any URL (`postgres://user:pass@host`).
 * Longest first, so a value that contains another is replaced whole
 */
export function collectSecretValues(
  source: Record<string, string | undefined> = process.env,
): string[] {
  const values = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && trimmed.length >= MIN_SECRET_LENGTH) values.add(trimmed);
  };

  for (const [name, value] of Object.entries(source)) {
    if (!value) continue;

    if (SECRET_ENV_NAME.test(name)) {
      add(value);
      // `Authorization=Basic abc,X-Key=def`: each value, and its token
      if (name.toUpperCase().endsWith("_HEADERS")) {
        for (const header of value.split(",")) {
          const headerValue = header.split("=").slice(1).join("=");
          add(headerValue);
          add(headerValue.trim().split(/\s+/).pop());
        }
      }
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      try {
        const { password } = new URL(value);
        if (password) {
          add(password);
          add(decodeURIComponent(password));
        }
      } catch {
        // Not a parseable URL, so no embedded credential
      }
    }
  }

  return [...values].sort((a, b) => b.length - a.length);
}

/** Replace every occurrence of a known secret value in a string */
function replaceSecretValues(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (result.includes(secret)) result = result.split(secret).join(REDACTED);
  }
  return result;
}

/**
 * Credentials that free text (error messages, stack traces) can carry: auth
 * scheme tokens, and the value of a sensitive key in embedded JSON or a
 * `key=value` pair
 */
const TEXT_CREDENTIAL_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Base64 credentials hold a digit, `+`, `/`, or padding; prose does not
  [
    /\b(Basic)\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/gi,
    `$1 ${REDACTED}`,
  ],
  [
    /("[^"]*(?:password|secret|token|api[-_]?key|authorization|credential|cookie|private[-_]?key|access[-_]?key)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    `$1"${REDACTED}"`,
  ],
  [
    /([A-Za-z0-9_-]*(?:password|secret|token|api[-_]?key|authorization|access[-_]?key)\s*=\s*)[^\s&,;"']+/gi,
    `$1${REDACTED}`,
  ],
];

/**
 * Redact credentials from free text before it is stored or published: any
 * literal value of a worker env secret, then auth tokens and sensitive key
 * values in whatever the text embeds (a failing step's config, a request's
 * headers)
 */
export function redactText(
  text: string,
  secrets: readonly string[] = collectSecretValues(),
): string {
  let result = replaceSecretValues(text, secrets);
  for (const [pattern, replacement] of TEXT_CREDENTIAL_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * Redact an error's message and stack in place, so every consumer (the run
 * record, the failure event, the engine's own run history, traces, logs) sees
 * the same safe text. Returns the error for rethrowing
 */
export function redactError<T>(error: T): T {
  if (!(error instanceof Error)) return error;

  const secrets = collectSecretValues();
  try {
    error.message = redactText(error.message, secrets);
    if (error.stack) error.stack = redactText(error.stack, secrets);
  } catch {
    // A frozen error cannot be rewritten; its text is redacted where stored
  }
  return error;
}

/**
 * The text a failed run or step stores: the message and stack, prefixed with
 * the error code for a VortexError, with credentials redacted
 */
export function formatStoredError(error: unknown): string {
  const baseMessage =
    error instanceof Error
      ? `${error.message}\n${error.stack || ""}`
      : String(error);

  return redactText(
    error instanceof VortexError
      ? `[${error.code}] ${baseMessage}`
      : baseMessage,
  );
}

/**
 * Recursively redact sensitive data from an object: values under sensitive
 * keys, values shaped like tokens, and any literal worker env secret inside a
 * string (a code step's resolved `{{ env.X }}` input under a key such as
 * `heraldKey`). Returns a deep clone with those replaced with "[REDACTED]"
 */
export function redactSensitive(
  obj: unknown,
  secrets: readonly string[] = collectSecretValues(),
): unknown {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (typeof obj === "string") {
    return isSensitiveValue(obj) ? REDACTED : replaceSecretValues(obj, secrets);
  }

  if (typeof obj !== "object") {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => redactSensitive(item, secrets));
  }

  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(obj)) {
    if (isSensitiveField(key)) {
      result[key] = REDACTED;
    } else {
      result[key] = redactSensitive(value, secrets);
    }
  }

  return result;
}
