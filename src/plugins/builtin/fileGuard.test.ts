/**
 * File plugin outbound guard tests for cloud endpoints.
 *
 * The Azure SDK builds its blob endpoint from the connection string
 * (`https://<account>.blob.<EndpointSuffix>`) or from the account name, so
 * those are vetted as well as any explicit `*Endpoint=`. S3 endpoints are
 * vetted for the executing org
 */

import { describe, expect, it } from "bun:test";

import { filePlugin } from "./file";

import type { PluginContext } from "../types";

const context: PluginContext = {
  workflowId: "wf-1",
  runId: "run-1",
  stepId: "step-1",
  organizationId: "org-a",
  config: {},
  secrets: {},
};

const read = filePlugin.actions.read.handler;

const azureRead = (providerConfig: Record<string, unknown>) =>
  read(
    {
      path: "a.txt",
      provider: "azure",
      providerConfig: { container: "c", ...providerConfig },
    },
    context,
  );

describe("Azure endpoints", () => {
  it("refuses an EndpointSuffix that builds an internal blob host", async () => {
    const result = await azureRead({
      connectionString:
        "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=a2V5;EndpointSuffix=fractal-vortex.svc.cluster.local",
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/private\/internal/);
  });

  it("refuses an explicit internal BlobEndpoint", async () => {
    const result = await azureRead({
      connectionString:
        "AccountName=acct;AccountKey=a2V5;BlobEndpoint=http://169.254.169.254/",
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/private\/internal/);
  });

  it("refuses the development-storage shortcut", async () => {
    const result = await azureRead({
      connectionString: "UseDevelopmentStorage=true",
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/private\/internal/);
  });

  it("refuses an account name that rewrites the endpoint host", async () => {
    const result = await azureRead({
      accountName: "x@127.0.0.1:10000/acct?",
      accountKey: "a2V5",
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/private\/internal/);
  });
});

describe("S3 endpoints", () => {
  it("refuses an internal custom endpoint", async () => {
    const result = await read(
      {
        path: "a.txt",
        provider: "s3",
        providerConfig: {
          bucket: "b",
          endpoint: "http://garage.fractal-storage.svc:3900",
        },
      },
      context,
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/private\/internal/);
  });
});
