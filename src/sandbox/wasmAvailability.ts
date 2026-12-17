/**
 * WASM Sandbox Availability
 *
 * Checks once whether the QuickJS/Extism WASM isolate can start in this
 * runtime, so a code step that needs it fails at once with a clear error
 * instead of hanging until its timeout.
 *
 * The evaluator is built with extism-js and imports WASI preview 1. Extism's
 * Bun build reports no WASI support, so under Bun the isolate cannot start:
 * the error is raised inside Extism's worker thread and the call never
 * settles. Instantiating the evaluator on the calling thread surfaces that
 * error synchronously, which is what the probe does.
 */

import { resolve } from "node:path";

import { createPlugin as extismCreatePlugin } from "@extism/extism";

/** Whether the WASM isolate can start, and why not when it cannot */
type WasmSandboxStatus =
  | { available: true }
  | { available: false; reason: string };

type ProbeOptions = {
  /** Plugin factory (defaults to Extism's) */
  createPlugin?: (
    ...args: Parameters<typeof extismCreatePlugin>
  ) => Promise<{ close: () => Promise<void> }>;
  /** Path to the evaluator module (defaults to the bundled one) */
  wasmPath?: string;
};

/** Path to the compiled QuickJS evaluator */
const getEvaluatorWasmPath = (): string =>
  resolve(import.meta.dir, "wasm", "evaluator.wasm");

/**
 * Try to start the evaluator once on this thread.
 * Never throws: a failure is reported as `{ available: false, reason }`
 */
const probeWasmSandbox = async (
  options: ProbeOptions = {},
): Promise<WasmSandboxStatus> => {
  const createPlugin = options.createPlugin ?? extismCreatePlugin;
  const wasmPath = options.wasmPath ?? getEvaluatorWasmPath();

  try {
    const data = await Bun.file(wasmPath).bytes();
    const plugin = await createPlugin(
      { wasm: [{ data }] },
      { useWasi: true, runInWorker: false },
    );
    await plugin.close();
    return { available: true };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
};

let probe: () => Promise<WasmSandboxStatus> = () => probeWasmSandbox();
let status: Promise<WasmSandboxStatus> | null = null;

/** Whether the WASM isolate can start (probed once per process) */
const getWasmSandboxStatus = (): Promise<WasmSandboxStatus> => {
  status ??= probe();
  return status;
};

/** Forget the probed status, optionally swapping the probe (tests) */
const resetWasmSandboxStatus = (
  nextProbe?: () => Promise<WasmSandboxStatus>,
): void => {
  probe = nextProbe ?? (() => probeWasmSandbox());
  status = null;
};

export type { WasmSandboxStatus };
export {
  getEvaluatorWasmPath,
  getWasmSandboxStatus,
  probeWasmSandbox,
  resetWasmSandboxStatus,
};
