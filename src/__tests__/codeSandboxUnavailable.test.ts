import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { resolve } from "node:path";

import logger from "lib/logger";
import { createExecutionContext, executeStep } from "../dsl/executor";
import { SandboxUnavailableError } from "../sandbox/runner";
import {
  probeWasmSandbox,
  resetWasmSandboxStatus,
} from "../sandbox/wasmAvailability";

import type { Step, WorkflowDefinition } from "../dsl/types";

/**
 * A code step whose sandbox cannot start must fail at once, with a clear
 * error, a log line and an alert. The WASM isolate cannot start under Bun
 * (Extism's Bun build has no WASI, which the QuickJS evaluator needs), and a
 * step that asked for it used to hang until its timeout instead, so every
 * email step routed there failed without saying why
 */

const WASI_UNSUPPORTED = "WASI is not supported on this platform";

afterEach(() => {
  resetWasmSandboxStatus();
});

describe("probeWasmSandbox", () => {
  it("reports the isolate unavailable when the runtime has no WASI", async () => {
    const status = await probeWasmSandbox({
      createPlugin: async () => {
        throw new Error(WASI_UNSUPPORTED);
      },
    });

    expect(status).toEqual({ available: false, reason: WASI_UNSUPPORTED });
  });

  it("reports the isolate unavailable when the evaluator module is missing", async () => {
    const status = await probeWasmSandbox({
      wasmPath: "/nonexistent/evaluator.wasm",
    });

    expect(status.available).toBe(false);
  });

  it("reports the isolate available, and closes the probe, when it starts", async () => {
    let closed = false;
    const status = await probeWasmSandbox({
      createPlugin: async () =>
        ({
          close: async () => {
            closed = true;
          },
        }) as never,
    });

    expect(status).toEqual({ available: true });
    expect(closed).toBe(true);
  });
});

describe("code step with an unavailable sandbox", () => {
  const codeStep = (sandbox: string): Step =>
    ({
      id: "build",
      type: "code",
      name: "Build",
      position: { x: 0, y: 0 },
      code: { sandbox, source: "return { ok: true };" },
    }) as Step;

  const run = (step: Step, organizationId: string) =>
    executeStep(
      { version: "1.0", steps: [step], edges: [] } as WorkflowDefinition,
      step,
      createExecutionContext("wf-1", "run-1", {}, organizationId),
    );

  it("fails at once with a sandbox-unavailable error, a log line and no hang", async () => {
    resetWasmSandboxStatus(async () => ({
      available: false,
      reason: WASI_UNSUPPORTED,
    }));
    const logged = spyOn(logger, "error").mockImplementation(() => {});

    try {
      const started = performance.now();
      const error = await run(codeStep("worker"), "user-org").catch((e) => e);

      expect(error).toBeInstanceOf(SandboxUnavailableError);
      // the run history shows a plain reason, never runtime internals
      expect(error.message).not.toContain("WASI");
      expect(performance.now() - started).toBeLessThan(1_000);

      // The spy sees every error logged in the process, including late async
      // work from other test files, so count only this step's log line
      const sandboxLogs = logged.mock.calls.filter(([message]) =>
        String(message).includes("sandbox unavailable"),
      );
      expect(sandboxLogs).toHaveLength(1);
      const [, meta] = sandboxLogs[0] ?? [];
      expect(meta).toMatchObject({
        workflowId: "wf-1",
        runId: "run-1",
        stepId: "build",
        requestedSandbox: "worker",
        sandbox: "wasm",
        reason: WASI_UNSUPPORTED,
      });
    } finally {
      logged.mockRestore();
    }
  });

  it("is not retried, since a retry fails the same way", async () => {
    const { VortexError } = await import("lib/errors");
    const error = new SandboxUnavailableError("wasm");

    expect(error).toBeInstanceOf(VortexError);
    expect(error.code).toBe("CONFIG_ERROR");
  });
});

describe("real WASM isolate under Bun", () => {
  // Runs in a child process: the test preload replaces Extism with a host-side
  // fake, which is why this failure never showed up in tests
  it("either runs or fails at once, and never waits out its timeout", async () => {
    const extismModule = resolve(import.meta.dir, "../sandbox/extism.ts");
    const script = `
      const { runExtismSandbox } = await import(${JSON.stringify(extismModule)});
      const started = performance.now();
      let outcome;
      try {
        const { output } = await runExtismSandbox({
          source: "return { sum: 1 + 1 };",
          inputs: {},
          limits: { memoryMb: 64, timeoutMs: 20000 },
        });
        outcome = { ok: true, output };
      } catch (error) {
        outcome = { ok: false, name: error.name };
      }
      console.log(JSON.stringify({ ...outcome, ms: performance.now() - started }));
      process.exit(0);
    `;

    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: resolve(import.meta.dir, "../.."),
      env: { ...process.env, NODE_ENV: "test" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(child.stdout).text();
    await child.exited;

    const line = stdout.trim().split("\n").at(-1) ?? "{}";
    const outcome = JSON.parse(line);

    if (outcome.ok) {
      expect(outcome.output).toEqual({ sum: 2 });
    } else {
      expect(outcome.name).toBe("SandboxUnavailableError");
    }
    expect(outcome.ms).toBeLessThan(5_000);
  }, 30_000);
});
