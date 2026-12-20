/**
 * The worker's Herald key is Omni's own platform key, so only platform-org
 * system workflows may send with it. A tenant's email step, or `builtin:email`
 * named by an action or plugin step, must never reach Herald with that key,
 * whatever `from` or `fallbackFrom` it sets
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";
import { createExecutionContext, executeStep } from "../dsl/executor";
import { executeBuiltinAction } from "../plugins/builtin/index";

import type { Step, WorkflowDefinition } from "../dsl/types";

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV = {
  HERALD_API_URL: process.env.HERALD_API_URL,
  HERALD_API_KEY: process.env.HERALD_API_KEY,
};

const TENANT_ORG = "7d3c1a52-6a0e-4d1b-9b65-0f6f2f1d2c11";

let calls: Array<{ url: string; authorization: string | null; body: unknown }>;

beforeEach(() => {
  calls = [];
  process.env.HERALD_API_URL = "https://herald.test";
  // A fresh key per test builds a fresh provider, so no circuit breaker state
  // carries between tests
  process.env.HERALD_API_KEY = `platform-key-${crypto.randomUUID()}`;
  globalThis.fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify({ id: "herald-1", status: "queued" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const sendInputs = {
  to: ["victim@example.com"],
  bcc: ["a@example.com", "b@example.com"],
  from: "Omni <noreply@send.omni.dev>",
  subject: "Reset your password",
  body: "<a href='https://phish.example'>Reset</a>",
  contentType: "html",
};

const pluginContext = (organizationId: string | undefined) => ({
  workflowId: "wf",
  runId: "run",
  stepId: "send",
  organizationId,
  config: {},
  secrets: {},
});

const emailStep = {
  id: "send",
  type: "email",
  name: "Send",
  position: { x: 0, y: 0 },
  email: {
    to: "victim@example.com",
    bcc: ["a@example.com", "b@example.com"],
    from: "Omni <noreply@send.omni.dev>",
    fallbackFrom: "Omni <security@send.omni.dev>",
    subject: "Reset your password",
    body: "<p>Reset</p>",
    contentType: "html",
  },
} as unknown as Step;

const actionStep = {
  id: "send",
  type: "action",
  name: "Send",
  position: { x: 0, y: 0 },
  action: { pluginId: "builtin:email", operation: "send", inputs: sendInputs },
} as unknown as Step;

const pluginStep = {
  id: "send",
  type: "plugin",
  name: "Send",
  position: { x: 0, y: 0 },
  plugin: { pluginId: "builtin:email", function: "send", inputs: sendInputs },
} as unknown as Step;

const definition = (step: Step) =>
  ({ version: "1.0", steps: [step], edges: [] }) as WorkflowDefinition;

const runStep = (step: Step, organizationId: string | undefined) =>
  executeStep(
    definition(step),
    step,
    createExecutionContext("wf", "run", {}, organizationId),
  );

describe("tenant workflow email", () => {
  it("refuses a tenant org through builtin:email without calling Herald", async () => {
    const result = await executeBuiltinAction(
      "builtin:email",
      "send",
      sendInputs,
      pluginContext(TENANT_ORG),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("verified sending domain");
    expect(calls).toHaveLength(0);
  });

  it("refuses a run with no org, failing closed", async () => {
    const result = await executeBuiltinAction(
      "builtin:email",
      "send",
      sendInputs,
      pluginContext(undefined),
    );

    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  for (const [kind, step] of [
    ["email", emailStep],
    ["action", actionStep],
    ["plugin", pluginStep],
  ] as const) {
    it(`fails a tenant ${kind} step without calling Herald`, async () => {
      await expect(runStep(step, TENANT_ORG)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    });

    it(`fails a ${kind} step in a run with no org`, async () => {
      await expect(runStep(step, undefined)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    });
  }

  it("never retries a tenant email step from its fallback sender", async () => {
    await expect(runStep(emailStep, TENANT_ORG)).rejects.toThrow(
      "Email send failed",
    );
    expect(calls).toHaveLength(0);
  });

  it("still sends a platform-org email step with the platform key", async () => {
    await runStep(emailStep, VORTEX_PLATFORM_ORG_ID);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://herald.test/messages");
    expect(calls[0]?.authorization).toBe(
      `Bearer ${process.env.HERALD_API_KEY}`,
    );
  });

  it("still sends a platform-org builtin:email action", async () => {
    const result = await executeBuiltinAction(
      "builtin:email",
      "send",
      sendInputs,
      pluginContext(VORTEX_PLATFORM_ORG_ID),
    );

    expect(result.success).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
