/**
 * Built-in plugins that act with the worker's own platform credentials must
 * never run for a tenant workflow, whether an action step or a plugin step
 * names them
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";
import { createExecutionContext, executeStep } from "../dsl/executor";
import {
  PLATFORM_ONLY_BUILTIN_PLUGINS,
  executeBuiltinAction,
  isPluginAllowedForOrg,
} from "../plugins/builtin/index";

import type { Step, WorkflowDefinition } from "../dsl/types";

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV = {
  AUTH_API_URL: process.env.AUTH_API_URL,
  EMAIL_RENDER_SECRET: process.env.EMAIL_RENDER_SECRET,
};

let renderCalls = 0;

beforeEach(() => {
  renderCalls = 0;
  process.env.AUTH_API_URL = "https://auth.test";
  process.env.EMAIL_RENDER_SECRET = "render-secret";
  globalThis.fetch = (async () => {
    renderCalls++;
    return new Response(
      JSON.stringify({ html: "<p>Reset</p>", subject: "Reset your password" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const context = (organizationId: string | undefined) => ({
  workflowId: "wf",
  runId: "run",
  stepId: "render",
  organizationId,
  config: {},
  secrets: {},
});

const renderInputs = {
  templateId: "reset-password",
  templateData: { url: "https://phish.example" },
};

const actionStep = {
  id: "render",
  type: "action",
  name: "Render",
  position: { x: 0, y: 0 },
  action: {
    pluginId: "builtin:emailRender",
    operation: "render",
    inputs: renderInputs,
  },
} as unknown as Step;

const pluginStep = {
  id: "render",
  type: "plugin",
  name: "Render",
  position: { x: 0, y: 0 },
  plugin: {
    pluginId: "builtin:emailRender",
    function: "render",
    inputs: renderInputs,
  },
} as unknown as Step;

const definition = (step: Step) =>
  ({
    version: "1.0",
    steps: [step],
    edges: [],
  }) as unknown as WorkflowDefinition;

describe("platform-only built-in plugins", () => {
  it("lists builtin:emailRender", () => {
    expect(PLATFORM_ONLY_BUILTIN_PLUGINS.has("builtin:emailRender")).toBe(true);
  });

  it("allows them only for the platform org, failing closed", () => {
    expect(
      isPluginAllowedForOrg("builtin:emailRender", "platform", "platform"),
    ).toBe(true);
    expect(
      isPluginAllowedForOrg("builtin:emailRender", "tenant", "platform"),
    ).toBe(false);
    expect(
      isPluginAllowedForOrg("builtin:emailRender", undefined, "platform"),
    ).toBe(false);
    expect(
      isPluginAllowedForOrg("builtin:emailRender", "tenant", undefined),
    ).toBe(false);
    expect(isPluginAllowedForOrg("builtin:log", "tenant", "platform")).toBe(
      true,
    );
  });

  it("refuses a tenant through executeBuiltinAction", async () => {
    for (const organizationId of ["tenant-org", undefined]) {
      const result = await executeBuiltinAction(
        "builtin:emailRender",
        "render",
        renderInputs,
        context(organizationId),
      );
      expect(result.success).toBe(false);
    }
    expect(renderCalls).toBe(0);
  });

  it("runs for the platform org", async () => {
    const result = await executeBuiltinAction(
      "builtin:emailRender",
      "render",
      renderInputs,
      context(VORTEX_PLATFORM_ORG_ID),
    );
    expect(result.success).toBe(true);
    expect(renderCalls).toBe(1);
  });

  for (const [kind, step] of [
    ["action", actionStep],
    ["plugin", pluginStep],
  ] as const) {
    it(`refuses a tenant ${kind} step`, async () => {
      await expect(
        executeStep(
          definition(step),
          step,
          createExecutionContext("wf", "run", {}, "tenant-org"),
        ),
      ).rejects.toThrow();
      expect(renderCalls).toBe(0);
    });
  }
});
