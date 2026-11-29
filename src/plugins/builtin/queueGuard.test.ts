/**
 * Queue plugin outbound guard and tenancy tests.
 *
 * Every provider connection a step configures is vetted before any socket
 * opens: RabbitMQ (which defaults to localhost guest:guest), Valkey (whose
 * password-only config defaulted to localhost, and whose empty config fell
 * back to the worker's shared cache for every org), and SQS (the SDK sends to
 * the queue URL's host). Memory queues are per org
 */

import { describe, expect, it } from "bun:test";

import { queuePlugin } from "./queue";

import type { PluginContext } from "../types";

const ORG_A = "org-a";
const ORG_B = "org-b";

const context = (organizationId?: string): PluginContext => ({
  workflowId: "wf-1",
  runId: "run-1",
  stepId: "step-1",
  organizationId,
  config: {},
  secrets: {},
});

const push = queuePlugin.actions.push.handler;
const length = queuePlugin.actions.length.handler;

describe("RabbitMQ provider", () => {
  it("refuses the localhost default when no host is configured", async () => {
    const result = await push(
      { queueName: "jobs", provider: "rabbitmq", message: { a: 1 } },
      context(ORG_A),
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/private\/internal/);
  });

  it("refuses internal and octal broker hosts", async () => {
    for (const providerConfig of [
      { url: "amqp://guest:guest@10.0.0.5:5672" },
      { url: "amqp://rabbitmq.fractal-vortex.svc.cluster.local" },
      { host: "0177.0.0.1" },
    ]) {
      const result = await push(
        { queueName: "jobs", provider: "rabbitmq", providerConfig, message: 1 },
        context(ORG_A),
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/private\/internal/);
    }
  });
});

describe("Valkey provider", () => {
  it("never lets a tenant fall back to the worker's shared cache", async () => {
    const result = await push(
      { queueName: "jobs", provider: "valkey", message: 1 },
      context(ORG_A),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("requires a url or host");
  });

  it("refuses a password-only config instead of connecting to localhost", async () => {
    const result = await push(
      {
        queueName: "jobs",
        provider: "valkey",
        providerConfig: { password: "x" },
        message: 1,
      },
      context(ORG_A),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("requires a url or host");
  });

  it("refuses internal hosts", async () => {
    for (const providerConfig of [
      { url: "redis://vortex-cache.fractal-vortex.svc:6379" },
      { url: "redis://012.0.0.1:6379" },
      { host: "localhost" },
      { host: "169.254.169.254", port: 6379 },
    ]) {
      const result = await push(
        { queueName: "jobs", provider: "valkey", providerConfig, message: 1 },
        context(ORG_A),
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/private\/internal/);
    }
  });
});

describe("SQS provider", () => {
  it("vets the queue URL the SDK will send to", async () => {
    for (const queueUrl of [
      "http://169.254.169.254/latest/meta-data",
      "http://localstack.fractal-vortex.svc:4566/000000000000/jobs",
    ]) {
      const result = await push(
        {
          queueName: "jobs",
          provider: "sqs",
          providerConfig: { queueUrl },
          message: 1,
        },
        context(ORG_A),
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/private\/internal/);
    }
  });
});

describe("memory provider", () => {
  it("keeps each org's queues separate", async () => {
    await push({ queueName: "shared-name", message: "a" }, context(ORG_A));

    const own = await length({ queueName: "shared-name" }, context(ORG_A));
    const other = await length({ queueName: "shared-name" }, context(ORG_B));
    expect(own.output?.length).toBe(1);
    expect(other.output?.length).toBe(0);
  });

  it("ignores an organizationId passed in step inputs", async () => {
    await push(
      { queueName: "spoof", message: "a", organizationId: ORG_B },
      context(ORG_A),
    );

    const victim = await length({ queueName: "spoof" }, context(ORG_B));
    expect(victim.output?.length).toBe(0);
  });
});
