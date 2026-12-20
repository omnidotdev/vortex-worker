import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";
import { createExecutionContext, executeStep } from "../dsl/executor";

import type { Step, WorkflowDefinition } from "../dsl/types";

/**
 * An email step's `replyTo` reaches Herald, so a workflow can send mail from
 * the platform sender while replies go to the address the event names (a Halo
 * store's support inbox). An empty resolved value sends no Reply-To
 */

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV = {
  HERALD_API_URL: process.env.HERALD_API_URL,
  HERALD_API_KEY: process.env.HERALD_API_KEY,
};

let sent: Array<Record<string, unknown>>;

beforeEach(() => {
  process.env.HERALD_API_URL = "https://herald.test";
  process.env.HERALD_API_KEY = "test-key";
  sent = [];
  globalThis.fetch = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: "herald-1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const emailStep = (replyTo?: string): Step =>
  ({
    id: "send-buyer",
    type: "email",
    name: "Email Buyer",
    position: { x: 0, y: 0 },
    email: {
      to: "buyer@example.com",
      subject: "Your order",
      body: "<p>Thanks</p>",
      contentType: "html",
      ...(replyTo === undefined ? {} : { replyTo }),
    },
  }) as Step;

const run = async (step: Step, variables: Record<string, unknown> = {}) => {
  const def: WorkflowDefinition = { version: "1.0", steps: [step], edges: [] };
  const ctx = createExecutionContext("wf", "run", {}, VORTEX_PLATFORM_ORG_ID);
  Object.assign(ctx.variables, variables);
  await executeStep(def, step, ctx);
};

describe("email step reply-to", () => {
  it("sends the resolved reply-to address to Herald", async () => {
    await run(emailStep("{{variables.replyTo}}"), {
      replyTo: "help@store.test",
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.replyTo).toBe("help@store.test");
  });

  it("sends no reply-to when the template resolves empty", async () => {
    await run(emailStep("{{variables.replyTo}}"), { replyTo: "" });

    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("replyTo");
  });

  it("sends no reply-to when the step has none", async () => {
    await run(emailStep());

    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("replyTo");
  });
});
