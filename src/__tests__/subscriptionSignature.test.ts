import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";

import {
  TIMESTAMPED_SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  buildSignatureHeaders,
} from "../events/subscription-delivery";

const hmac = (secret: string, data: string) =>
  createHmac("sha256", secret).update(data).digest("hex");

describe("buildSignatureHeaders", () => {
  const subscription = {
    hmacSecret: "test-secret",
    signatureHeader: "x-vortex-signature",
  };
  const body = JSON.stringify({ type: "demo.thing.happened", data: { a: 1 } });

  it("keeps the body-only signature in the configured header", async () => {
    const headers = await buildSignatureHeaders(subscription, body, 0);
    expect(headers["x-vortex-signature"]).toBe(hmac("test-secret", body));
  });

  it("stamps the delivery time in Unix seconds", async () => {
    const headers = await buildSignatureHeaders(
      subscription,
      body,
      1_700_000_000_999,
    );
    expect(headers[TIMESTAMP_HEADER]).toBe("1700000000");
  });

  it("binds the timestamp into the second signature", async () => {
    const headers = await buildSignatureHeaders(
      subscription,
      body,
      1_700_000_000_000,
    );
    expect(headers[TIMESTAMPED_SIGNATURE_HEADER]).toBe(
      hmac("test-secret", `1700000000.${body}`),
    );
  });

  it("produces a different timestamped signature for a different time", async () => {
    const a = await buildSignatureHeaders(subscription, body, 1_000_000);
    const b = await buildSignatureHeaders(subscription, body, 2_000_000);
    expect(a[TIMESTAMPED_SIGNATURE_HEADER]).not.toBe(
      b[TIMESTAMPED_SIGNATURE_HEADER],
    );
    expect(a["x-vortex-signature"]).toBe(b["x-vortex-signature"]);
  });
});
