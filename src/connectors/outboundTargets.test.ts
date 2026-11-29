/**
 * Connector outbound target tests.
 *
 * Pieces open their own sockets, so the executor vets every URL-valued input
 * and host-like field before a piece runs. Only a positively internal target
 * refuses the step; ordinary data fields are left alone
 */

import { describe, expect, it } from "bun:test";

import {
  assertSafeConnectorTargets,
  collectConnectorTargets,
} from "./outboundTargets";

describe("collectConnectorTargets", () => {
  it("collects URL values and host-like fields, including custom auth", () => {
    const targets = collectConnectorTargets(
      {
        url: "https://api.example.com/hook",
        nested: { callback: "http://169.254.169.254/latest" },
        body: "see http://example.com for details",
        to: "user@example.com",
      },
      {
        type: "custom_auth",
        fields: { host: "db.internal", port: "5432" },
      },
    );

    expect(targets.sort()).toEqual(
      [
        "db.internal",
        "http://169.254.169.254/latest",
        "https://api.example.com/hook",
      ].sort(),
    );
  });
});

describe("assertSafeConnectorTargets", () => {
  it("refuses an HTTP piece aimed at cloud metadata", async () => {
    await expect(
      assertSafeConnectorTargets(
        { url: "http://169.254.169.254/latest/meta-data", method: "GET" },
        undefined,
      ),
    ).rejects.toThrow(/private\/internal/);
  });

  it("refuses a database piece aimed at a cluster host", async () => {
    await expect(
      assertSafeConnectorTargets(
        {},
        {
          type: "custom_auth",
          fields: {
            host: "vortex-db-rw.fractal-vortex.svc.cluster.local",
            port: "5432",
          },
        },
      ),
    ).rejects.toThrow(/private\/internal/);
  });

  it("refuses a connection string to loopback", async () => {
    await expect(
      assertSafeConnectorTargets(
        { connectionString: "mongodb://127.0.0.1:27017/app" },
        undefined,
      ),
    ).rejects.toThrow(/private\/internal/);
  });

  it("allows public targets and ignores fields that are not hosts", async () => {
    await expect(
      assertSafeConnectorTargets(
        {
          url: "https://93.184.215.14/hook",
          // Not resolvable as a host: left to the piece, not refused
          server: "not-a-real-host-name.invalid",
          message: "hello",
        },
        undefined,
      ),
    ).resolves.toBeUndefined();
  });
});
