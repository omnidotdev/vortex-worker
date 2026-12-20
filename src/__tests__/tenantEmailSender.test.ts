/**
 * The worker's Herald key is Omni's own platform key, so only platform-org
 * system workflows may send with it. A tenant's email step, or `builtin:email`
 * named by an action or plugin step, must never reach Herald with that key,
 * whatever `from` or `fallbackFrom` it sets. A tenant's email is sent as its
 * own workspace through Herald's per-workspace route instead, with the
 * worker's workflow email key, and fails closed while that key is unset
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";
import { createExecutionContext, executeStep } from "../dsl/executor";
import { PLATFORM_TEMPLATE_ENV_KEYS } from "../dsl/templateEnv";
import { executeBuiltinAction } from "../plugins/builtin/index";

import type { Step, WorkflowDefinition } from "../dsl/types";

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV = {
  HERALD_API_URL: process.env.HERALD_API_URL,
  HERALD_API_KEY: process.env.HERALD_API_KEY,
  HERALD_WORKFLOW_EMAIL_KEY: process.env.HERALD_WORKFLOW_EMAIL_KEY,
};

const WORKFLOW_KEY = "workflow-email-key";

type Reply = { status: number; body: Record<string, unknown> };

const TENANT_ORG = "7d3c1a52-6a0e-4d1b-9b65-0f6f2f1d2c11";

let calls: Array<{
  url: string;
  authorization: string | null;
  body: Record<string, unknown>;
}>;
let replies: Reply[];

beforeEach(() => {
  calls = [];
  replies = [];
  delete process.env.HERALD_WORKFLOW_EMAIL_KEY;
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
    const reply = replies.shift() ?? {
      status: 200,
      body: { id: `herald-${calls.length}`, status: "queued" },
    };
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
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

describe("tenant workflow email sent as the workspace", () => {
  const workspaceUrl = `https://herald.test/internal/organizations/${TENANT_ORG}/messages`;

  beforeEach(() => {
    process.env.HERALD_WORKFLOW_EMAIL_KEY = WORKFLOW_KEY;
  });

  it("sends through the workspace route with the workflow key, never the platform key", async () => {
    await runStep(emailStep, TENANT_ORG);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(workspaceUrl);
    expect(calls[0]?.authorization).toBe(`Bearer ${WORKFLOW_KEY}`);
    expect(calls[0]?.body).toMatchObject({
      to: "victim@example.com",
      from: "Omni <noreply@send.omni.dev>",
      subject: "Reset your password",
      html: "<p>Reset</p>",
      bcc: ["a@example.com", "b@example.com"],
    });
    expect(calls[0]?.body.idempotencyKey).toMatch(/^vortex:[0-9a-f]{64}$/);
  });

  it("fans out one message per recipient, with copies on the first only", async () => {
    const result = await executeBuiltinAction(
      "builtin:email",
      "send",
      {
        ...sendInputs,
        to: ["one@example.com", "Two <two@example.com>"],
        cc: "copy@example.com",
      },
      pluginContext(TENANT_ORG),
    );

    expect(result.success).toBe(true);
    expect(calls.map((call) => call.body.to)).toEqual([
      "one@example.com",
      "two@example.com",
    ]);
    expect(calls[0]?.body.cc).toEqual(["copy@example.com"]);
    expect(calls[0]?.body.bcc).toEqual(["a@example.com", "b@example.com"]);
    expect(calls[1]?.body.cc).toBeUndefined();
    expect(calls[1]?.body.bcc).toBeUndefined();
    expect(calls[0]?.body.idempotencyKey).not.toBe(
      calls[1]?.body.idempotencyKey,
    );
  });

  it("keys a retried send the same, and a loop's next message differently", async () => {
    const send = (body: string) =>
      executeBuiltinAction(
        "builtin:email",
        "send",
        { ...sendInputs, body },
        pluginContext(TENANT_ORG),
      );

    await send("<p>First</p>");
    await send("<p>First</p>");
    await send("<p>Second</p>");

    const [first, retry, next] = calls.map((call) => call.body.idempotencyKey);
    expect(retry).toBe(first);
    expect(next).not.toBe(first);
  });

  it("takes the org from the run, never from the step inputs", async () => {
    await executeBuiltinAction(
      "builtin:email",
      "send",
      { ...sendInputs, organizationId: "11111111-1111-4111-8111-111111111111" },
      pluginContext(TENANT_ORG),
    );

    expect(calls[0]?.url).toBe(workspaceUrl);
  });

  it("leaves from out when the step sets none, so Herald uses the workspace default", async () => {
    const { from: _from, ...inputs } = sendInputs;
    await executeBuiltinAction(
      "builtin:email",
      "send",
      inputs,
      pluginContext(TENANT_ORG),
    );

    expect(calls[0]?.body.from).toBeUndefined();
  });

  it("escapes a plain-text body into the html part", async () => {
    await executeBuiltinAction(
      "builtin:email",
      "send",
      { ...sendInputs, contentType: "text", body: "<b>hi</b>\nthere" },
      pluginContext(TENANT_ORG),
    );

    expect(calls[0]?.body.html).toBe("&lt;b&gt;hi&lt;/b&gt;<br>there");
    expect(calls[0]?.body.text).toBe("<b>hi</b>\nthere");
  });

  it("retries once from the fallback sender when Herald refuses the sender domain", async () => {
    replies = [
      {
        status: 422,
        body: {
          code: "unverified_domain",
          error: "Sender domain is not a verified sending domain",
        },
      },
    ];

    await runStep(emailStep, TENANT_ORG);

    expect(calls.map((call) => call.body.from)).toEqual([
      "Omni <noreply@send.omni.dev>",
      "Omni <security@send.omni.dev>",
    ]);
    expect(calls.every((call) => call.url === workspaceUrl)).toBe(true);
  });

  it("fails the step when a retry replays a message Herald never sent", async () => {
    // a Herald outage stores the message as failed; the step's retry replays
    // it under the same idempotency key with a 200
    replies = [
      {
        status: 502,
        body: { code: "engine_unavailable", error: "Mail engine unavailable" },
      },
      { status: 200, body: { id: "m1", status: "failed" } },
    ];

    for (let attempt = 0; attempt < 2; attempt++)
      await expect(runStep(emailStep, TENANT_ORG)).rejects.toThrow(
        "Email send failed",
      );
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body.idempotencyKey).toBe(calls[0]?.body.idempotencyKey);
  });

  it("treats a replay of a message that went out as sent", async () => {
    replies = [{ status: 200, body: { id: "m1", status: "delivered" } }];

    await runStep(emailStep, TENANT_ORG);
    expect(calls).toHaveLength(1);
  });

  it("fails clearly with no recipients or with attachments", async () => {
    for (const inputs of [
      { ...sendInputs, to: [] },
      {
        ...sendInputs,
        attachments: [{ filename: "a.pdf", content: "AA==" }],
      },
    ]) {
      const result = await executeBuiltinAction(
        "builtin:email",
        "send",
        inputs,
        pluginContext(TENANT_ORG),
      );
      expect(result.success).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it("fails the step with Herald's reason when it refuses the send", async () => {
    replies = [
      {
        status: 403,
        body: {
          code: "sender_not_allowed",
          error: "This sender domain is reserved for Omni",
        },
      },
    ];

    await expect(runStep(emailStep, TENANT_ORG)).rejects.toThrow(
      "Email send failed",
    );
    expect(calls).toHaveLength(1);
  });

  it("never exposes the workflow email key to workflow templates", () => {
    expect(PLATFORM_TEMPLATE_ENV_KEYS).not.toContain(
      "HERALD_WORKFLOW_EMAIL_KEY",
    );
  });

  it("still fails closed for a run with no org", async () => {
    await expect(runStep(emailStep, undefined)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("still sends the platform org with the platform key", async () => {
    await runStep(emailStep, VORTEX_PLATFORM_ORG_ID);

    expect(calls[0]?.url).toBe("https://herald.test/messages");
    expect(calls[0]?.authorization).not.toBe(`Bearer ${WORKFLOW_KEY}`);
  });
});
