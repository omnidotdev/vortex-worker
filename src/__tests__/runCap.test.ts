/**
 * Monthly run-cap tests.
 *
 * Covers the pure admission logic (counting against the shared usage counter,
 * refusing at the cap, self-hosted bypass), the rejection recorder (visible
 * marker, metering, throttling), entitlement resolution that never fails open
 * to unlimited, and a source check that every run-starting path in the worker
 * goes through `admitRuns` before inserting a run
 */

import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  UNLIMITED,
  createEntitlementsResolver,
  parseLimitValue,
  resolveLimit,
} from "../billing/entitlements";
import {
  EXECUTIONS_METER,
  createRejectionRecorder,
  createRunAdmission,
  currentPeriodStart,
} from "../billing/runAdmission";

import type { EntitlementsResponse } from "@omnidotdev/providers/billing";
import type { RunRejection, UsageStore } from "../billing/runAdmission";

/** In-memory usage store with the same guarded-upsert semantics as Postgres */
const memoryStore = () => {
  const counts = new Map<string, number>();
  const store: UsageStore = {
    async reserve(organizationId, meterKey, periodStart, units, limit) {
      const key = `${organizationId}:${meterKey}:${periodStart}`;
      const current = counts.get(key) ?? 0;
      if (limit !== UNLIMITED && current + units > limit) return false;
      counts.set(key, current + units);
      return true;
    },
  };
  return { store, counts };
};

// Values are typed as strings by the shared billing type, but Aether sends raw
// JSON, so tests feed both shapes
const entitlements = (
  values: Record<string, string | number | boolean>,
): EntitlementsResponse => ({
  billingAccountId: "ba-1",
  entityType: "organization",
  entityId: "org-1",
  entitlementVersion: 1,
  entitlements: Object.entries(values).map(([featureKey, value]) => ({
    id: featureKey,
    productId: "vortex",
    featureKey,
    value: value as string,
    source: "plan",
    validFrom: "2026-01-01T00:00:00Z",
    validUntil: null,
  })),
});

const DEFAULTS = {
  max_executions_per_month: { free: 2500, pro: 50_000, team: 250_000 },
};

describe("createRunAdmission", () => {
  const NOW = new Date("2026-11-15T12:00:00Z");

  const build = (limit: number, billingEnabled = true) => {
    const { store, counts } = memoryStore();
    const rejections: RunRejection[] = [];
    const admit = createRunAdmission({
      billingEnabled,
      getRunLimit: async () => limit,
      store,
      onRejected: async (r) => {
        rejections.push(r);
      },
      now: () => NOW,
    });
    return { admit, counts, rejections };
  };

  const request = {
    organizationId: "org-1",
    workflowId: "wf-1",
    trigger: "kafka",
  };

  it("admits runs under the cap and counts them in the current month", async () => {
    const { admit, counts } = build(3);

    expect(await admit(request)).toBe(true);
    expect(await admit(request)).toBe(true);
    expect(counts.get(`org-1:${EXECUTIONS_METER}:2026-11-01`)).toBe(2);
  });

  it("refuses the run once the monthly cap is reached and records it", async () => {
    const { admit, rejections } = build(2);

    expect(await admit(request)).toBe(true);
    expect(await admit(request)).toBe(true);
    expect(await admit(request)).toBe(false);
    expect(rejections).toEqual([
      {
        organizationId: "org-1",
        workflowId: "wf-1",
        trigger: "kafka",
        units: 1,
      },
    ]);
  });

  it("refuses a batch larger than the remaining allowance without consuming it", async () => {
    const { admit, counts } = build(5);

    expect(await admit({ ...request, units: 4 })).toBe(true);
    expect(await admit({ ...request, units: 2 })).toBe(false);
    expect(counts.get(`org-1:${EXECUTIONS_METER}:2026-11-01`)).toBe(4);
  });

  it("refuses a request larger than the whole allowance", async () => {
    const { admit, counts } = build(2);

    expect(await admit({ ...request, units: 3 })).toBe(false);
    expect(counts.size).toBe(0);
  });

  it("admits without limit when the plan is unlimited", async () => {
    const { admit } = build(UNLIMITED);

    for (let i = 0; i < 10; i++) expect(await admit(request)).toBe(true);
  });

  it("admits everything when billing is not configured (self-hosted)", async () => {
    const { admit, counts } = build(0, false);

    expect(await admit(request)).toBe(true);
    expect(counts.size).toBe(0);
  });

  it("propagates store errors so a run is never started uncounted", async () => {
    const admit = createRunAdmission({
      billingEnabled: true,
      getRunLimit: async () => 10,
      store: {
        reserve: async () => {
          throw new Error("db down");
        },
      },
      onRejected: async () => {},
    });

    await expect(admit(request)).rejects.toThrow("db down");
  });

  it("keys the counter by UTC calendar month", () => {
    expect(currentPeriodStart(new Date("2026-01-31T23:59:59Z"))).toBe(
      "2026-01-01",
    );
    expect(currentPeriodStart(new Date("2026-12-01T00:00:00Z"))).toBe(
      "2026-12-01",
    );
  });
});

describe("createRejectionRecorder", () => {
  const rejection: RunRejection = {
    organizationId: "org-1",
    workflowId: "wf-1",
    trigger: "kafka",
    units: 1,
  };

  it("writes a visible marker and reports the first refusal", async () => {
    const markers: RunRejection[] = [];
    const reports: Array<[string, number]> = [];
    const record = createRejectionRecorder({
      writeMarker: async (r) => {
        markers.push(r);
      },
      reportRejected: (org, units) => reports.push([org, units]),
      log: () => {},
      now: () => 0,
    });

    await record(rejection);

    expect(markers).toEqual([rejection]);
    expect(reports).toEqual([["org-1", 1]]);
  });

  it("throttles markers per workflow and reports the tallied refusals later", async () => {
    let clock = 0;
    const markers: RunRejection[] = [];
    const reports: Array<[string, number]> = [];
    const logged: RunRejection[] = [];
    const record = createRejectionRecorder({
      writeMarker: async (r) => {
        markers.push(r);
      },
      reportRejected: (org, units) => reports.push([org, units]),
      log: (r) => logged.push(r),
      intervalMs: 1_000,
      now: () => clock,
    });

    await record(rejection);
    clock = 500;
    await record(rejection);
    await record(rejection);
    clock = 1_500;
    await record(rejection);

    expect(logged).toHaveLength(4);
    expect(markers).toHaveLength(2);
    expect(reports).toEqual([
      ["org-1", 1],
      ["org-1", 3],
    ]);
  });

  it("never throws when recording fails", async () => {
    const record = createRejectionRecorder({
      writeMarker: async () => {
        throw new Error("insert failed");
      },
      reportRejected: () => {},
      log: () => {},
    });

    await expect(record(rejection)).resolves.toBeUndefined();
  });
});

describe("entitlement resolution", () => {
  it("parses explicit values and never treats garbage as unlimited", () => {
    expect(parseLimitValue("2500")).toBe(2500);
    expect(parseLimitValue("-1")).toBe(UNLIMITED);
    expect(parseLimitValue("unlimited")).toBe(UNLIMITED);
    expect(parseLimitValue("lots")).toBeNull();
    expect(parseLimitValue("")).toBeNull();
    expect(parseLimitValue("-5")).toBeNull();
    expect(parseLimitValue(undefined)).toBeNull();
  });

  it("parses the raw JSON values Aether actually sends", () => {
    expect(parseLimitValue(250000)).toBe(250000);
    expect(parseLimitValue(0)).toBe(0);
    expect(parseLimitValue(-1)).toBe(UNLIMITED);
    expect(parseLimitValue(12.9)).toBe(12);
    expect(parseLimitValue(true)).toBe(1);
    expect(parseLimitValue(false)).toBe(0);
    expect(parseLimitValue(" 2500 ")).toBe(2500);
  });

  it("returns null for a numeric or structured value it cannot trust", () => {
    expect(parseLimitValue(-7)).toBeNull();
    expect(parseLimitValue(Number.NaN)).toBeNull();
    expect(parseLimitValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseLimitValue({ limit: 5 })).toBeNull();
    expect(parseLimitValue([1])).toBeNull();
  });

  it("resolves the numeric limit Aether sends on the wire", () => {
    // The platform workspace's plan as Aether serves it: a JSON number
    // limit and a string tier. This used to throw, failing every run start
    const plan = entitlements({
      tier: "team",
      max_executions_per_month: 250000,
    });

    expect(
      resolveLimit(plan, "max_executions_per_month", DEFAULTS, "vortex"),
    ).toBe(250_000);
    expect(
      resolveLimit(
        entitlements({ tier: "pro", max_executions_per_month: -1 }),
        "max_executions_per_month",
        DEFAULTS,
        "vortex",
      ),
    ).toBe(UNLIMITED);
  });

  it("reads a non-string tier as the free tier", () => {
    expect(
      resolveLimit(
        entitlements({ tier: 3, max_executions_per_month: "garbage" }),
        "max_executions_per_month",
        DEFAULTS,
        "vortex",
      ),
    ).toBe(2500);
  });

  it("falls back to the tier default when the value is unparseable", () => {
    const limit = resolveLimit(
      entitlements({ tier: "pro", max_executions_per_month: "NaN" }),
      "max_executions_per_month",
      DEFAULTS,
      "vortex",
    );

    expect(limit).toBe(50_000);
  });

  it("uses the free tier when there are no entitlements", () => {
    expect(
      resolveLimit(null, "max_executions_per_month", DEFAULTS, "vortex"),
    ).toBe(2500);
  });

  it("closes an unknown key rather than leaving it unlimited", () => {
    expect(resolveLimit(null, "unknown_key", DEFAULTS, "vortex")).toBe(0);
  });

  it("treats not_found as the free tier", async () => {
    const resolver = createEntitlementsResolver({
      billing: { getEntitlementsResult: async () => ({ status: "not_found" }) },
      appId: "vortex",
    });

    expect(await resolver.resolve("org-1")).toBeNull();
  });

  it("keeps the last known plan while billing is unavailable", async () => {
    let up = true;
    const plan = entitlements({ tier: "team" });
    const resolver = createEntitlementsResolver({
      billing: {
        getEntitlementsResult: async () =>
          up
            ? { status: "success", data: plan }
            : { status: "unavailable", error: "down" },
      },
      appId: "vortex",
    });

    expect(await resolver.resolve("org-1")).toBe(plan);
    up = false;
    expect(await resolver.resolve("org-1")).toBe(plan);
    // A workspace never seen before degrades to free, not unlimited
    expect(await resolver.resolve("org-2")).toBeNull();
  });

  it("treats a thrown billing call as unavailable", async () => {
    const resolver = createEntitlementsResolver({
      billing: {
        getEntitlementsResult: async () => {
          throw new Error("boom");
        },
      },
      appId: "vortex",
    });

    expect(await resolver.resolve("org-1")).toBeNull();
  });
});

describe("every run start is admitted against the cap", () => {
  const srcDir = join(import.meta.dir, "..");

  const runStartFiles = [
    ...readdirSync(join(srcDir, "triggers"))
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => join("triggers", f)),
    join("events", "router.ts"),
  ].filter((file) =>
    readFileSync(join(srcDir, file), "utf8").includes(
      ".insert(workflowRunTable)",
    ),
  );

  it("finds the trigger runners and router", () => {
    // 13 trigger runners, the schedule flusher, and the event router
    expect(runStartFiles.length).toBeGreaterThanOrEqual(15);
  });

  for (const file of runStartFiles) {
    it(`${file} calls admitRuns before each run insert`, () => {
      const source = readFileSync(join(srcDir, file), "utf8");
      const inserts = source.split(".insert(workflowRunTable)").length - 1;
      // The router takes admitRuns as an injected dependency (`deps.admitRuns`)
      const admission = /await (?:deps\.)?admitRuns\(/g;
      const admissions = source.match(admission)?.length ?? 0;

      expect(admissions).toBeGreaterThanOrEqual(inserts);
      expect(source.search(admission)).toBeLessThan(
        source.indexOf(".insert(workflowRunTable)"),
      );
    });
  }

  for (const file of [
    join("dsl", "executor.ts"),
    join("plugins", "builtin", "subworkflow.ts"),
    join("workflows", "dsl.workflow.ts"),
  ]) {
    it(`${file} admits a subworkflow or new run before creating it`, () => {
      const source = readFileSync(join(srcDir, file), "utf8");

      expect(source.indexOf("await admitRuns(")).toBeGreaterThan(-1);
      expect(source.indexOf("await admitRuns(")).toBeLessThan(
        source.lastIndexOf("createWorkflowRun({"),
      );
    });
  }
});
