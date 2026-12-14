/**
 * Internal secret rotation: while INTERNAL_API_SECRET is rotated, the worker
 * still accepts the value being retired, so vortex-api and the worker can pick
 * up the new one at different times without a refused event push
 */

import { describe, expect, it } from "bun:test";

import { isInternalSecret } from "../lib/internalSecret";

const CURRENT = "c".repeat(64);
const PREVIOUS = "p".repeat(64);

describe("isInternalSecret", () => {
  it("accepts the current secret", () => {
    expect(isInternalSecret(CURRENT, [CURRENT, undefined])).toBe(true);
  });

  it("accepts the previous secret during a rotation", () => {
    expect(isInternalSecret(PREVIOUS, [CURRENT, PREVIOUS])).toBe(true);
  });

  it("refuses the previous secret once it is unset", () => {
    expect(isInternalSecret(PREVIOUS, [CURRENT, undefined])).toBe(false);
    expect(isInternalSecret(PREVIOUS, [CURRENT, ""])).toBe(false);
  });

  it("refuses other keys, and everything when nothing is configured", () => {
    expect(isInternalSecret("x".repeat(64), [CURRENT, PREVIOUS])).toBe(false);
    expect(isInternalSecret("", [CURRENT, PREVIOUS])).toBe(false);
    expect(isInternalSecret("", [undefined, undefined])).toBe(false);
  });
});
