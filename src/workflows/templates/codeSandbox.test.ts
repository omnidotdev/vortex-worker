import { describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The bundled platform templates call Herald and other services with `fetch`,
 * which only the in-process `native` sandbox provides. Any other sandbox
 * lands in the WASM isolate, which has no `fetch` and cannot start under Bun,
 * so a template code step that does not ask for `native` never runs
 */

const templateDir = import.meta.dir;
const templates = readdirSync(templateDir).filter((f) => f.endsWith(".json"));

describe("bundled template code steps", () => {
  for (const file of templates) {
    it(`${file} runs every code step in the native sandbox`, async () => {
      const template = await Bun.file(resolve(templateDir, file)).json();
      const codeSteps = (
        template.steps as Array<{
          id: string;
          type: string;
          code?: { sandbox?: string };
        }>
      ).filter((s) => s.type === "code");

      for (const step of codeSteps) {
        expect({ step: step.id, sandbox: step.code?.sandbox }).toEqual({
          step: step.id,
          sandbox: "native",
        });
      }
    });
  }
});
