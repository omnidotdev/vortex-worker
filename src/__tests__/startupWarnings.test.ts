/**
 * Startup warnings for optional integrations.
 *
 * The worker boots with only its required env; each optional integration left
 * unset is named at boot with the feature it turns off. VORTEX_API_KEY is the
 * key the fractal-email-send workflow looks recipients up on the Vortex
 * suppression list with, so without it that check is off and the boot log must
 * say so rather than the workflow quietly passing everyone
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { optionalEnvWarnings } from "lib/config/env.config";

const SUPPRESSION_WARNING =
  "VORTEX_API_KEY not set, email suppression check disabled";

const configured = {
  AUTHZ_API_URL: "https://authz.test",
  BILLING_API_URL: "https://billing.test",
  CHRONICLE_API_URL: "https://chronicle.test",
  VORTEX_API_KEY: "lookup-key",
  ENCRYPTION_KEY: "key",
  HERALD_WORKFLOW_EMAIL_KEY: "workflow-email-key",
  ALERT_EMAIL_TO: "ops@example.com",
};

describe("optionalEnvWarnings", () => {
  test("warns that the email suppression check is off without VORTEX_API_KEY", () => {
    for (const key of [undefined, ""]) {
      expect(
        optionalEnvWarnings({ ...configured, VORTEX_API_KEY: key }),
      ).toEqual([SUPPRESSION_WARNING]);
    }
  });

  test("warns that workspace email is off without HERALD_WORKFLOW_EMAIL_KEY", () => {
    expect(
      optionalEnvWarnings({ ...configured, HERALD_WORKFLOW_EMAIL_KEY: "" }),
    ).toEqual([
      "HERALD_WORKFLOW_EMAIL_KEY not set, workspace email from workflows disabled",
    ]);
  });

  test("warns that give-up alerts are off without ALERT_EMAIL_TO", () => {
    expect(optionalEnvWarnings({ ...configured, ALERT_EMAIL_TO: "" })).toEqual([
      "ALERT_EMAIL_TO not set, delivery give-up alert emails disabled",
    ]);
  });

  test("warns about nothing once every optional integration is set", () => {
    expect(optionalEnvWarnings(configured)).toEqual([]);
  });

  test("names each unset variable and the feature it disables", () => {
    const warnings = optionalEnvWarnings({});

    expect(warnings).toHaveLength(Object.keys(configured).length);
    for (const warning of warnings) {
      expect(warning).toMatch(/^[A-Z_]+ not set, .+ disabled$/);
    }
  });
});

describe("worker boot", () => {
  /** Load the env config in a fresh process, as the worker does first at boot */
  const boot = async (env: Record<string, string>) => {
    const proc = Bun.spawn(
      ["bun", "-e", "await import('lib/config/env.config')"],
      {
        cwd: resolve(import.meta.dir, "../.."),
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", ...env },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stderr };
  };

  test("warns, and keeps booting, when VORTEX_API_KEY is unset", async () => {
    const { exitCode, stderr } = await boot({});

    expect(exitCode).toBe(0);
    expect(stderr).toContain(SUPPRESSION_WARNING);
  });

  test("does not warn once VORTEX_API_KEY is set", async () => {
    const { exitCode, stderr } = await boot({ VORTEX_API_KEY: "lookup-key" });

    expect(exitCode).toBe(0);
    expect(stderr).not.toContain("VORTEX_API_KEY");
  });
});
