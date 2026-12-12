import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { sealLikeApi } from "events/__tests__/sealLikeApi";

import { isSealedTargetUrl, openTargetUrl } from "./targetUrl";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");
const URL_WITH_TOKEN =
  "https://hooks.slack.com/services/T0000/B0000/abcdefghijklmnopqrstWXYZ";

let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env.ENCRYPTION_KEY;
  process.env.ENCRYPTION_KEY = KEY;
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = savedKey;
});

describe("openTargetUrl", () => {
  it("opens a target sealed by vortex-api", () => {
    const sealed = sealLikeApi(URL_WITH_TOKEN, KEY);

    expect(isSealedTargetUrl(sealed)).toBe(true);
    expect(openTargetUrl(sealed)).toBe(URL_WITH_TOKEN);
  });

  it("passes a legacy plaintext target through unchanged", () => {
    expect(isSealedTargetUrl(URL_WITH_TOKEN)).toBe(false);
    expect(openTargetUrl(URL_WITH_TOKEN)).toBe(URL_WITH_TOKEN);
  });

  it("refuses a target sealed under another key", () => {
    expect(() =>
      openTargetUrl(sealLikeApi(URL_WITH_TOKEN, OTHER_KEY)),
    ).toThrow();
  });

  it("refuses a sealed target when no key is configured", () => {
    const sealed = sealLikeApi(URL_WITH_TOKEN, KEY);
    delete process.env.ENCRYPTION_KEY;

    expect(() => openTargetUrl(sealed)).toThrow();
  });
});
