import { describe, expect, it } from "bun:test";

import { createOpsAlerter } from "./opsAlert";

const config = {
  apiUrl: "https://herald.test/",
  apiKey: "test-key",
  to: "ops@example.com",
  from: "alerts@example.com",
};

const alert = { key: "delivery-dlq:sub-1", subject: "Stuck", lines: ["a<b"] };

/** A fetch that records each request and answers with `status` */
const recorder = (status = 200) => {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response("{}", { status });
  }) as unknown as typeof globalThis.fetch;
  return { requests, fetch };
};

describe("createOpsAlerter", () => {
  it("emails the operators through Herald with an hourly idempotency key", async () => {
    const { requests, fetch } = recorder();
    const send = createOpsAlerter({
      service: "vortex-worker",
      config,
      fetch,
      now: () => new Date("2026-12-25T13:42:00Z"),
    });

    expect(await send(alert)).toBe("sent");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://herald.test/messages");
    expect(
      (requests[0]?.init.headers as Record<string, string>).authorization,
    ).toBe("Bearer test-key");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      to: "ops@example.com",
      from: "alerts@example.com",
      subject: "Stuck",
      text: "a<b",
      html: "<p>a&lt;b</p>",
      idempotencyKey: "vortex-worker:delivery-dlq:sub-1:2026-12-25T13",
    });
  });

  it("sends a key at most once an hour, however often it is raised", async () => {
    const { requests, fetch } = recorder();
    let now = new Date("2026-12-25T13:00:00Z");
    const send = createOpsAlerter({
      service: "vortex-worker",
      config,
      fetch,
      now: () => now,
    });

    expect(await send(alert)).toBe("sent");
    // Every relay tick for the next hour
    for (let minute = 1; minute < 60; minute++) {
      now = new Date(Date.UTC(2026, 11, 25, 13, minute));
      expect(await send(alert)).toBe("throttled");
    }
    // Another key is not held back by the first
    expect(await send({ ...alert, key: "other" })).toBe("sent");

    now = new Date("2026-12-25T14:00:00Z");
    expect(await send(alert)).toBe("sent");
    expect(requests).toHaveLength(3);
  });

  it("does not let concurrent raises of one key both send", async () => {
    const { requests, fetch } = recorder();
    const send = createOpsAlerter({ service: "vortex-worker", config, fetch });

    expect(await Promise.all([send(alert), send(alert)])).toEqual([
      "sent",
      "throttled",
    ]);
    expect(requests).toHaveLength(1);
  });

  it("tries again after a few minutes when Herald refuses, never throwing", async () => {
    const { requests, fetch } = recorder(503);
    let now = new Date("2026-12-25T13:00:00Z");
    const send = createOpsAlerter({
      service: "vortex-worker",
      config,
      fetch,
      now: () => now,
    });

    expect(await send(alert)).toBe("failed");
    now = new Date("2026-12-25T13:04:00Z");
    expect(await send(alert)).toBe("throttled");
    now = new Date("2026-12-25T13:05:00Z");
    expect(await send(alert)).toBe("failed");
    expect(requests).toHaveLength(2);
  });

  it("stays off and sends nothing when any setting is missing", async () => {
    const { requests, fetch } = recorder();

    for (const missing of ["apiUrl", "apiKey", "to", "from"] as const) {
      const send = createOpsAlerter({
        service: "vortex-worker",
        config: { ...config, [missing]: "" },
        fetch,
      });
      expect(await send(alert)).toBe("disabled");
    }
    expect(requests).toHaveLength(0);
  });
});
