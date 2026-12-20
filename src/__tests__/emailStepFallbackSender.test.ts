import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";
import { createExecutionContext, executeStep } from "../dsl/executor";
import {
  isSenderRefusal,
  senderDomain,
} from "../plugins/builtin/senderRefusal";

import type { Step, WorkflowDefinition } from "../dsl/types";

/**
 * An email step with a `fallbackFrom` retries once from it when Herald refuses
 * the From address (a store's own domain not verified yet), so the recipient
 * still gets the email. Any other failure fails the step without a retry
 */

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV = {
  HERALD_API_URL: process.env.HERALD_API_URL,
  HERALD_API_KEY: process.env.HERALD_API_KEY,
};

const STORE_FROM = "Aerial Biotechnics <orders@send.aerialbiotechnics.com>";
const PLATFORM_FROM = "Aerial Biotechnics <orders@send.omni.dev>";

const UNVERIFIED = {
  status: 422,
  body: {
    error: "Sender domain is not a verified sending domain",
    code: "unverified_domain",
  },
};
const SUPPRESSED = {
  status: 422,
  body: { error: "Recipient is suppressed", code: "suppressed" },
};
const OK = { status: 200, body: { id: "herald-1" } };

type Reply = { status: number; body: Record<string, unknown> };

let sent: Array<Record<string, unknown>>;
let replies: Reply[];

beforeEach(() => {
  process.env.HERALD_API_URL = "https://herald.test";
  // A fresh key per test builds a fresh Herald provider, so refusals counted
  // by its circuit breaker never carry into the next test or test file
  process.env.HERALD_API_KEY = `test-key-${crypto.randomUUID()}`;
  sent = [];
  replies = [];
  globalThis.fetch = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    sent.push(JSON.parse(String(init?.body)));
    const reply = replies.shift() ?? OK;
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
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

const emailStep = (fallbackFrom?: string): Step =>
  ({
    id: "send-buyer",
    type: "email",
    name: "Email Buyer",
    position: { x: 0, y: 0 },
    email: {
      to: "buyer@example.com",
      from: "{{variables.from}}",
      subject: "Your order",
      body: "<p>Thanks</p>",
      contentType: "html",
      ...(fallbackFrom === undefined ? {} : { fallbackFrom }),
    },
  }) as Step;

const run = async (step: Step, variables: Record<string, unknown>) => {
  const def: WorkflowDefinition = { version: "1.0", steps: [step], edges: [] };
  const ctx = createExecutionContext("wf", "run", {}, VORTEX_PLATFORM_ORG_ID);
  Object.assign(ctx.variables, variables);
  return executeStep(def, step, ctx);
};

describe("email step fallback sender", () => {
  it("retries once from the fallback when Herald refuses the sender domain", async () => {
    replies = [UNVERIFIED, OK];

    await run(emailStep("{{variables.fallbackFrom}}"), {
      from: STORE_FROM,
      fallbackFrom: PLATFORM_FROM,
    });

    expect(sent.map((message) => message.from)).toEqual([
      STORE_FROM,
      PLATFORM_FROM,
    ]);
    expect(sent[1]?.to).toEqual(sent[0]?.to);
    expect(sent[1]?.subject).toBe(sent[0]?.subject);
  });

  it("fails without a retry on any other error", async () => {
    replies = [SUPPRESSED, OK];

    await expect(
      run(emailStep("{{variables.fallbackFrom}}"), {
        from: STORE_FROM,
        fallbackFrom: PLATFORM_FROM,
      }),
    ).rejects.toThrow("Email send failed");
    expect(sent).toHaveLength(1);
  });

  it("fails when the fallback is refused too, after one retry", async () => {
    replies = [UNVERIFIED, UNVERIFIED, OK];

    await expect(
      run(emailStep("{{variables.fallbackFrom}}"), {
        from: STORE_FROM,
        fallbackFrom: PLATFORM_FROM,
      }),
    ).rejects.toThrow("Email send failed");
    expect(sent).toHaveLength(2);
  });

  it("never retries without a fallback, or with the same sender", async () => {
    for (const [step, fallbackFrom] of [
      [emailStep(), undefined],
      [emailStep("{{variables.fallbackFrom}}"), ""],
      [emailStep("{{variables.fallbackFrom}}"), STORE_FROM],
    ] as const) {
      sent = [];
      replies = [UNVERIFIED, OK];

      await expect(
        run(step, { from: STORE_FROM, fallbackFrom }),
      ).rejects.toThrow("Email send failed");
      expect(sent).toHaveLength(1);
    }
  });
});

describe("isSenderRefusal", () => {
  it("matches Herald's sender refusals", () => {
    expect(
      isSenderRefusal(
        "Herald responded 422: Sender domain is not a verified sending domain",
      ),
    ).toBe(true);
    expect(
      isSenderRefusal(
        "Herald responded 422: The sender address isn't valid. Use a name and address like Acme <hello@mail.acme.com>.",
      ),
    ).toBe(true);
  });

  it("does not match other failures", () => {
    for (const error of [
      "Herald responded 422: Recipient is suppressed",
      "Herald responded 503: Sender domain is not a verified sending domain",
      "Herald responded 401: Unauthorized",
      "fetch failed",
      undefined,
    ]) {
      expect(isSenderRefusal(error)).toBe(false);
    }
  });
});

describe("senderDomain", () => {
  it("reads the domain of a named or bare sender", () => {
    expect(senderDomain(STORE_FROM)).toBe("send.aerialbiotechnics.com");
    expect(senderDomain("orders@Send.Omni.dev")).toBe("send.omni.dev");
    expect(senderDomain("nobody")).toBeNull();
    expect(senderDomain(undefined)).toBeNull();
  });
});
