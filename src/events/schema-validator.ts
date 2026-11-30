/**
 * Event schema validation using Ajv.
 *
 * Registered schemas declare their JSON Schema dialect in `$schema`. Draft
 * 2020-12 (what the schema registry seeds) needs Ajv's 2020 build; the default
 * Ajv class only knows draft-07 and refuses to compile a 2020-12 schema. A
 * schema without `$schema` is treated as draft-07, Ajv's default dialect
 */
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

import logger from "lib/logger";

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

// Registered schemas use standard formats (`date-time`, ...); Ajv's strict
// mode refuses to compile a schema whose format it does not know
const ajvDraft07 = addFormats(new Ajv({ allErrors: true }));
const ajv2020 = addFormats(new Ajv2020({ allErrors: true }));

export type Enforcement = "strict" | "warn" | "none";

export type SchemaEntry = {
  name: string;
  enforcement: Enforcement;
  payloadSchema: Record<string, unknown>;
};

type ValidationResult =
  | { valid: true; warnings?: string[] }
  | { valid: false; errors: string[] };

type Validator = ReturnType<typeof ajv2020.compile>;

/**
 * Compiled validators keyed by schema name and content, so an updated
 * registered schema is recompiled instead of served from a stale entry
 */
const validatorCache = new Map<string, Validator>();

const cacheKey = (schema: SchemaEntry): string =>
  `${schema.name}\u0000${JSON.stringify(schema.payloadSchema)}`;

/** Pick the Ajv instance for a schema's declared dialect */
const ajvFor = (payloadSchema: Record<string, unknown>): Ajv | Ajv2020 => {
  const dialect = payloadSchema.$schema;
  if (
    typeof dialect === "string" &&
    dialect.replace(/#$/, "") === DRAFT_2020_12
  ) {
    return ajv2020;
  }
  return ajvDraft07;
};

/**
 * Compile a registered schema with the Ajv build for its dialect. Throws when
 * the schema itself is invalid
 */
function compileSchema(payloadSchema: Record<string, unknown>): Validator {
  return ajvFor(payloadSchema).compile(payloadSchema) as Validator;
}

function getValidator(schema: SchemaEntry): Validator {
  const key = cacheKey(schema);
  const cached = validatorCache.get(key);
  if (cached) return cached;
  // Drop older versions of this schema's compiled validator
  for (const existing of validatorCache.keys()) {
    if (existing.startsWith(`${schema.name}\u0000`)) {
      validatorCache.delete(existing);
    }
  }
  const compiled = compileSchema(schema.payloadSchema);
  validatorCache.set(key, compiled);
  return compiled;
}

/**
 * Validate event data against a registered schema.
 * @param data - Event payload to validate
 * @param schema - Schema entry with enforcement level
 * @returns Validation result with errors or warnings
 */
function validateEventData(
  data: Record<string, unknown>,
  schema: SchemaEntry,
): ValidationResult {
  if (schema.enforcement === "none") return { valid: true };

  let validate: Validator;
  try {
    validate = getValidator(schema);
  } catch (err) {
    // A broken registered schema is an operator error: report it loudly but
    // never drop events because of it
    logger.error("Event schema failed to compile, skipping validation", {
      schemaName: schema.name,
      error: err instanceof Error ? err.message : String(err),
    });
    return { valid: true, warnings: ["schema failed to compile"] };
  }

  const isValid = validate(data);

  if (isValid) return { valid: true };

  const errorMessages =
    validate.errors?.map((e) => `${e.instancePath || "/"} ${e.message}`) ?? [];

  if (schema.enforcement === "warn") {
    logger.warn("Event schema validation warnings", {
      schemaName: schema.name,
      errors: errorMessages,
    });
    return { valid: true, warnings: errorMessages };
  }

  // strict
  return { valid: false, errors: errorMessages };
}

/** Remove a schema's cached compiled validators so the next call recompiles */
function invalidateSchemaCache(name: string): void {
  for (const key of validatorCache.keys()) {
    if (key.startsWith(`${name}\u0000`)) validatorCache.delete(key);
  }
}

export { compileSchema, invalidateSchemaCache, validateEventData };
