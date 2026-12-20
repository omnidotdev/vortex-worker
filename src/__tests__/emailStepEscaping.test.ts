import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";
import { createExecutionContext, executeStep } from "../dsl/executor";

import type { Step, WorkflowDefinition } from "../dsl/types";

/**
 * An HTML email step escapes every template value it inserts into the body,
 * so names a workflow's event carries (a store, a product, a buyer) reach the
 * recipient as text, never as markup. A step whose body is complete HTML built
 * by a renderer that escaped its own values opts out with `trustedHtml`.
 * Header-bound values never carry a line break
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

const IMG = "<img src=x onerror=alert(1)>";
const BREAKOUT = `"><a href="https://evil.test">x</a>`;
const SINGLE = `'><a href='https://evil.test'>x</a>`;

const emailStep = (email: Record<string, unknown>): Step =>
  ({
    id: "send",
    type: "email",
    name: "Email",
    position: { x: 0, y: 0 },
    email: { to: "buyer@example.com", subject: "Your order", ...email },
  }) as Step;

const run = async (step: Step, variables: Record<string, unknown> = {}) => {
  const def: WorkflowDefinition = { version: "1.0", steps: [step], edges: [] };
  const ctx = createExecutionContext("wf", "run", {}, VORTEX_PLATFORM_ORG_ID);
  Object.assign(ctx.variables, variables);
  return executeStep(def, step, ctx);
};

/** The HTML Herald received for the only send */
const sentHtml = () => {
  expect(sent).toHaveLength(1);
  const payload = sent[0] as Record<string, unknown>;
  return String(payload.html ?? payload.body ?? "");
};

describe("html email step escaping", () => {
  it("escapes a value embedded in an HTML body", async () => {
    await run(
      emailStep({
        contentType: "html",
        body: "<p>{{variables.store}} sent <a href='{{variables.link}}'>{{variables.item}}</a></p>",
      }),
      { store: IMG, link: SINGLE, item: BREAKOUT },
    );

    const html = sentHtml();
    expect(html).not.toContain("<img");
    expect(html).not.toContain('<a href="https://evil.test');
    expect(html).not.toContain("<a href='https://evil.test");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&#39;&gt;&lt;a href=&#39;");
    expect(html).toContain("&quot;&gt;&lt;a href=&quot;");
    expect(html.startsWith("<p>")).toBe(true);
  });

  it("escapes an HTML body that is one whole value", async () => {
    await run(emailStep({ contentType: "html", body: "{{variables.html}}" }), {
      html: IMG,
    });

    expect(sentHtml()).toBe("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("sends a trusted, pre-built HTML body as built", async () => {
    await run(
      emailStep({
        contentType: "html",
        trustedHtml: true,
        body: "{{variables.html}}",
      }),
      { html: "<p>Thanks for your order</p>" },
    );

    expect(sentHtml()).toBe("<p>Thanks for your order</p>");
  });

  it("leaves a plain text body unescaped", async () => {
    await run(emailStep({ body: "Thanks from {{variables.store}}" }), {
      store: "Tom & Jerry's",
    });

    expect(sentHtml()).toBe("Thanks from Tom & Jerry's");
  });

  it("keeps the subject on one line", async () => {
    await run(
      emailStep({
        contentType: "html",
        subject: "Your {{variables.store}} order",
        body: "<p>Hi</p>",
      }),
      { store: "Shop\r\nBcc: victim@evil.test" },
    );

    expect(sent).toHaveLength(1);
    expect(String(sent[0]?.subject)).not.toMatch(/[\r\n]/);
    expect(sent[0]?.subject).toBe("Your Shop Bcc: victim@evil.test order");
  });

  it("refuses an address with a line break and sends nothing", async () => {
    await expect(
      run(emailStep({ body: "Hi", replyTo: "{{variables.replyTo}}" }), {
        replyTo: "help@store.test\r\nBcc: victim@evil.test",
      }),
    ).rejects.toThrow();
    await expect(
      run(emailStep({ body: "Hi", to: "{{variables.to}}" }), {
        to: "a@example.com\nBcc: victim@evil.test",
      }),
    ).rejects.toThrow();

    expect(sent).toHaveLength(0);
  });
});
