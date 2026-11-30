import { describe, expect, it } from "bun:test";

import {
  applyTransform,
  bridgeTierSyncEvent,
  evaluateCondition,
  normalizeToCloudEvent,
} from "../router";

import type { OmniEvent } from "../types";

/** Build a minimal OmniEvent for tests, overriding only what matters. */
const makeEvent = (overrides: Partial<OmniEvent> = {}): OmniEvent => ({
  id: "e1",
  type: "task.created",
  source: "omni.runa",
  data: {},
  timestamp: "2026-01-01T00:00:00Z",
  organizationId: "org1",
  ...overrides,
});

/** Mock Hatchet client that records `event.push` calls. */
const makeHatchetSpy = () => {
  const pushes: { name: string; payload: unknown }[] = [];
  const hatchet = {
    event: {
      push: async (name: string, payload: unknown) => {
        pushes.push({ name, payload });
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: test double for the Hatchet client
  } as any;
  return { hatchet, pushes };
};

describe("evaluateCondition", () => {
  it("returns true when condition is null (no filter)", () => {
    expect(evaluateCondition(null, { status: "ok" })).toBe(true);
  });

  it("returns true when JSONPath matches", () => {
    expect(evaluateCondition("$.status", { status: "error" })).toBe(true);
  });

  it("returns false when JSONPath returns empty (no match)", () => {
    expect(evaluateCondition("$.nonexistent", { status: "ok" })).toBe(false);
  });

  it("returns true for nested path match", () => {
    expect(evaluateCondition("$.user.id", { user: { id: 42 } })).toBe(true);
  });

  it("returns false for nested path miss", () => {
    expect(evaluateCondition("$.user.email", { user: { id: 42 } })).toBe(false);
  });

  it("returns false on invalid JSONPath expression (safe fallback)", () => {
    expect(evaluateCondition("!!!invalid", {})).toBe(false);
  });

  it("returns true when JSONPath matches a falsy value (false)", () => {
    expect(evaluateCondition("$.active", { active: false })).toBe(true);
  });

  it("returns true when JSONPath matches a zero value", () => {
    expect(evaluateCondition("$.count", { count: 0 })).toBe(true);
  });

  it("returns true when condition is an empty string (not a valid path, treated as invalid)", () => {
    // Empty string is not null, it goes through JSONPath evaluation and returns false
    expect(evaluateCondition("", {})).toBe(false);
  });
});

describe("bridgeTierSyncEvent (trust boundary)", () => {
  it("does NOT bridge a tenant-sourced platform.plan.updated event", async () => {
    const { hatchet, pushes } = makeHatchetSpy();
    const event = makeEvent({
      type: "platform.plan.updated",
      source: "omni.runa", // a tenant/product source, not the platform
      data: { planId: "plan-1" },
    });

    await bridgeTierSyncEvent(event, hatchet);

    expect(pushes).toHaveLength(0);
  });

  it("does NOT bridge a forged omni.platform-lookalike source", async () => {
    const { hatchet, pushes } = makeHatchetSpy();
    const event = makeEvent({
      type: "platform.plan.updated",
      source: "omni.platform.evil",
      data: { planId: "plan-1" },
    });

    await bridgeTierSyncEvent(event, hatchet);

    expect(pushes).toHaveLength(0);
  });

  it("bridges a genuine platform-sourced plan event to tier:sync", async () => {
    const { hatchet, pushes } = makeHatchetSpy();
    const event = makeEvent({
      type: "platform.plan.updated",
      source: "omni.platform",
      data: { planId: "plan-1", entityType: "plan" },
    });

    await bridgeTierSyncEvent(event, hatchet);

    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.name).toBe("tier:sync");
    expect((pushes[0]?.payload as { planId?: string }).planId).toBe("plan-1");
  });

  it("ignores non-tier-sync event types even from the platform source", async () => {
    const { hatchet, pushes } = makeHatchetSpy();
    const event = makeEvent({
      type: "task.created",
      source: "omni.platform",
    });

    await bridgeTierSyncEvent(event, hatchet);

    expect(pushes).toHaveLength(0);
  });
});

describe("applyTransform", () => {
  it("returns original data when transform is null", async () => {
    const data = { count: 5 };
    expect(await applyTransform(null, data)).toEqual(data);
  });

  it("transforms data with a JSONata expression", async () => {
    const data = { count: 5, price: 10 };
    const result = await applyTransform("{ 'total': count * price }", data);
    expect(result).toEqual({ total: 50 });
  });

  it("extracts a field with JSONata", async () => {
    const data = { user: { id: "u1", name: "Alice" } };
    const result = await applyTransform("user.id", data);
    expect(result).toBe("u1");
  });

  it("returns original data on invalid expression (safe fallback)", async () => {
    const data = { count: 5 };
    expect(await applyTransform("!!!invalid$$$", data)).toEqual(data);
  });
});

describe("normalizeToCloudEvent", () => {
  it("adds specversion if missing", () => {
    const event = {
      id: "e1",
      type: "task.created",
      source: "omni.runa",
      data: {},
      timestamp: "2026-01-01T00:00:00Z",
      organizationId: "org1",
    };
    const normalized = normalizeToCloudEvent(event);
    expect(normalized.specversion).toBe("1.0");
  });

  it("preserves existing specversion", () => {
    const event = {
      id: "e1",
      type: "task.created",
      source: "omni.runa",
      data: {},
      timestamp: "2026-01-01T00:00:00Z",
      organizationId: "org1",
      specversion: "1.0",
    };
    const normalized = normalizeToCloudEvent(event);
    expect(normalized.specversion).toBe("1.0");
  });

  it("sets time from timestamp if not present", () => {
    const event = {
      id: "e1",
      type: "task.created",
      source: "omni.runa",
      data: {},
      timestamp: "2026-01-01T00:00:00Z",
      organizationId: "org1",
    };
    const normalized = normalizeToCloudEvent(event);
    expect(normalized.time).toBe("2026-01-01T00:00:00Z");
  });

  it("sets omniorgid from organizationId", () => {
    const event = {
      id: "e1",
      type: "task.created",
      source: "omni.runa",
      data: {},
      timestamp: "2026-01-01T00:00:00Z",
      organizationId: "org1",
    };
    const normalized = normalizeToCloudEvent(event);
    expect(normalized.omniorgid).toBe("org1");
  });

  it("defaults datacontenttype to application/json", () => {
    const event = {
      id: "e1",
      type: "task.created",
      source: "omni.runa",
      data: {},
      timestamp: "2026-01-01T00:00:00Z",
      organizationId: "org1",
    };
    const normalized = normalizeToCloudEvent(event);
    expect(normalized.datacontenttype).toBe("application/json");
  });
});
