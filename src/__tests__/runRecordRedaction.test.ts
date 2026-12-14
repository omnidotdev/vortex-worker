/**
 * Run record credential redaction tests.
 *
 * The seeded catalog-sync workflow carried a literal service secret in the
 * Authorization header of a step whose type the DSL does not define. Every run
 * failed with an error that embedded the whole step, so each failure copied
 * the secret into the run record, the step log, and the published failure
 * event. Separately, code steps stored their resolved `{{ env.X }}` inputs, so
 * a key under a plain name (`heraldKey`) was kept in every step result.
 *
 * These tests assert that what the worker stores for a run (errors, step
 * results) never carries a credential: not an Authorization value, not any
 * literal worker env secret
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
  collectSecretValues,
  formatStoredError,
  redactError,
  redactSensitive,
  redactText,
} from "../db/redact";
import { createExecutionContext, executeStep } from "../dsl/executor";
import { ConfigError, ExecutionError } from "../lib/errors";

import type { Step, WorkflowDefinition } from "../dsl/types";

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";

const SERVICE_SECRET = "svc-0123456789abcdef0123456789abcdef";
const HERALD_KEY = "hk_live_9f8e7d6c5b4a39281706";
const DB_PASSWORD = "pg-pass-5a4b3c2d1e0f9a8b";

const fakeEnv: Record<string, string> = {
  INTERNAL_API_SECRET: SERVICE_SECRET,
  HERALD_API_KEY: HERALD_KEY,
  HERALD_API_URL: "https://api.herald.example.test",
  DATABASE_URL: `postgresql://vortex:${DB_PASSWORD}@db:5432/vortex`,
  OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic b3RlbDpvdGVsLXBhc3N3b3Jk",
};

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [key, value] of Object.entries(fakeEnv)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The step the old catalog-sync seed stored, secret and all */
const legacyHttpStep = {
  id: "sync-catalog",
  type: "http",
  name: "Sync integration catalog from npm",
  config: {
    method: "POST",
    url: "/api/v1/internal/catalog/sync",
    headers: {
      Authorization: `Bearer ${SERVICE_SECRET}`,
      "Content-Type": "application/json",
    },
    body: {},
    timeout: 60000,
  },
} as unknown as Step;

const expectNoCredential = (text: string) => {
  expect(text).not.toContain(SERVICE_SECRET);
  expect(text).not.toContain(HERALD_KEY);
  expect(text).not.toContain(DB_PASSWORD);
};

describe("collectSecretValues", () => {
  it("collects secret-named values, URL passwords, and header tokens", () => {
    const secrets = collectSecretValues({
      ...fakeEnv,
      KEYSTONE_API_URL: "https://api.keystone.example.test",
      NODE_ENV: "production",
      SHORT_SECRET: "tiny",
    });

    expect(secrets).toContain(SERVICE_SECRET);
    expect(secrets).toContain(HERALD_KEY);
    expect(secrets).toContain(DB_PASSWORD);
    expect(secrets).toContain("b3RlbDpvdGVsLXBhc3N3b3Jk");

    // URLs, plain settings, and values too short to be credentials stay
    expect(secrets).not.toContain("https://api.herald.example.test");
    expect(secrets).not.toContain("https://api.keystone.example.test");
    expect(secrets).not.toContain("production");
    expect(secrets).not.toContain("tiny");
  });
});

describe("stored errors", () => {
  it("never store the step config an error embeds", () => {
    // The shape of the stored catalog-sync failure
    const error = new Error(
      `Pattern matching error: no pattern matches value ${JSON.stringify(legacyHttpStep)}`,
    );

    const stored = formatStoredError(error);

    expectNoCredential(stored);
    expect(stored).not.toMatch(/Bearer\s+\S{8,}/);
    expect(stored).toContain("sync-catalog");
  });

  it("redact any literal env secret, wherever it sits in the text", () => {
    const stored = formatStoredError(
      new ExecutionError(
        `Herald rejected key ${HERALD_KEY}; connect to postgresql://vortex:${DB_PASSWORD}@db failed`,
      ),
    );

    expectNoCredential(stored);
    expect(stored.startsWith("[EXECUTION_FAILED] Herald rejected key")).toBe(
      true,
    );
  });

  it("redact auth tokens and sensitive keys that are not env secrets", () => {
    const text = redactText(
      'headers {"Authorization":"Bearer tenant-token-abcdef123456","x-api-key":"k-123"} url ?token=abc123&page=2 auth Basic dXNlcjpwYXNzd29yZA==',
      [],
    );

    expect(text).not.toContain("tenant-token-abcdef123456");
    expect(text).not.toContain("k-123");
    expect(text).not.toContain("abc123");
    expect(text).not.toContain("dXNlcjpwYXNzd29yZA==");
    expect(text).toContain("page=2");
  });

  it("leave ordinary error text readable", () => {
    const message =
      "Basic authentication required: Bearer token missing for step send";
    expect(redactText(message, [])).toBe(message);
  });

  it("rewrite the error itself, so events and the engine see safe text", () => {
    const error = new Error(`call failed with Bearer ${SERVICE_SECRET}`);

    expect(redactError(error)).toBe(error);
    expectNoCredential(error.message);
    expectNoCredential(error.stack ?? "");
  });
});

describe("stored step results", () => {
  it("redact a resolved env secret under a plain input name", () => {
    // A code step's result keeps its resolved inputs; `heraldKey` matches no
    // sensitive key pattern, so only the value check catches it
    const result = {
      sandbox: "native",
      inputs: {
        heraldUrl: "https://api.herald.example.test",
        heraldKey: HERALD_KEY,
      },
      output: { sent: 1, note: `used ${HERALD_KEY}` },
    };

    const stored = redactSensitive(result) as typeof result;

    expectNoCredential(JSON.stringify(stored));
    expect(stored.inputs.heraldUrl).toBe("https://api.herald.example.test");
    expect(stored.output.sent).toBe(1);
  });
});

describe("executing a step of an unknown type", () => {
  it("fails naming the step, without its config", async () => {
    const def = {
      version: "1.0",
      steps: [legacyHttpStep],
      edges: [],
    } as unknown as WorkflowDefinition;
    const ctx = createExecutionContext("wf-1", "run-1", {}, PLATFORM_ORG);

    let caught: unknown;
    try {
      await executeStep(def, legacyHttpStep, ctx);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const error = caught as ConfigError;
    expect(error.message).toBe(
      'Unknown step type "http" in step "sync-catalog"',
    );
    expectNoCredential(formatStoredError(error));
    expect(`${error.message}\n${error.stack}`).not.toContain("Bearer");
  });
});

describe("a step that fails with a templated secret", () => {
  it("rejects with the secret already redacted", async () => {
    const step = {
      id: "fail",
      type: "error",
      name: "Fail",
      position: { x: 0, y: 0 },
      error: {
        errorType: "Custom",
        message: "Herald refused {{ env.HERALD_API_KEY }}",
        fatal: false,
      },
    } as unknown as Step;
    const def = {
      version: "1.0",
      steps: [step],
      edges: [],
    } as unknown as WorkflowDefinition;
    const ctx = createExecutionContext("wf-1", "run-1", {}, PLATFORM_ORG);

    let caught: unknown;
    try {
      await executeStep(def, step, ctx);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toContain("Herald refused");
    expectNoCredential(`${error.message}\n${error.stack}`);
  });
});
