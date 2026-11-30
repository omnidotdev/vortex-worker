import { describe, expect, it } from "bun:test";

import { runWithRetry } from "../consumer";
import { TimeoutError } from "../withTimeout";

const noSleep = async () => {};

describe("runWithRetry", () => {
  it("retries a failed handler, then succeeds", async () => {
    let calls = 0;
    const retries: number[] = [];

    await runWithRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("connection terminated");
      },
      {
        delaysMs: [500, 2_000],
        sleep: noSleep,
        onRetry: (_err, attempt) => retries.push(attempt),
      },
    );

    expect(calls).toBe(3);
    expect(retries).toEqual([1, 2]);
  });

  it("rethrows the last error once the retries run out", async () => {
    let calls = 0;
    const slept: number[] = [];

    await expect(
      runWithRetry(
        async () => {
          calls += 1;
          throw new Error(`failure ${calls}`);
        },
        {
          delaysMs: [500, 2_000],
          sleep: async (ms) => {
            slept.push(ms);
          },
        },
      ),
    ).rejects.toThrow("failure 3");
    expect(slept).toEqual([500, 2_000]);
  });

  it("does not retry a handler or route deadline, since that work may still be running", async () => {
    for (const label of ["handler:x.created", "route:x.created"]) {
      let calls = 0;
      await expect(
        runWithRetry(
          async () => {
            calls += 1;
            throw new TimeoutError(label, 20_000);
          },
          { delaysMs: [500], sleep: noSleep },
        ),
      ).rejects.toBeInstanceOf(TimeoutError);
      expect(calls).toBe(1);
    }
  });

  it("retries an inner timeout whose work already settled", async () => {
    let calls = 0;
    await runWithRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw new TimeoutError("dispatch:workflow:execute", 5);
      },
      { delaysMs: [500], sleep: noSleep },
    );
    expect(calls).toBe(2);
  });
});
