/**
 * Outbound guard coverage.
 *
 * Every client whose target a workflow, trigger, subscription, plugin, or MCP
 * server definition chooses must go through `lib/ssrf` (`guardedFetch`,
 * `vetWebSocketUrl`, `assertSafeEndpoint`, ...). This scans those modules so a
 * bare `fetch(` or an unvetted socket cannot creep back in
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(src, path), "utf8");

/** Modules whose HTTP targets come from workflow or trigger config */
const GUARDED_FETCH_MODULES = [
  "activities/http.activity.ts",
  "adapters/polling.adapter.ts",
  "adapters/sse.adapter.ts",
  "dsl/saga-executor.ts",
  "events/subscription-delivery.ts",
  "plugins/builtin/agent.ts",
  "plugins/builtin/graphql.ts",
  "plugins/builtin/html.ts",
  "plugins/builtin/http.ts",
  "plugins/builtin/modelRegistry.ts",
  "plugins/builtin/queue.ts",
  "plugins/host.ts",
];

/** Trigger runners that connect to a workflow-chosen endpoint */
const VETTED_TRIGGERS = [
  "triggers/amqp.ts",
  "triggers/cdc.ts",
  "triggers/grpc.ts",
  "triggers/kafka.ts",
  "triggers/mqtt.ts",
  "triggers/nats.ts",
  "triggers/redis.ts",
  "triggers/s3.ts",
  "triggers/sqs.ts",
];

describe("outbound guard coverage", () => {
  for (const file of GUARDED_FETCH_MODULES) {
    it(`${file} never calls bare fetch`, () => {
      expect(read(file)).not.toMatch(/(?<![.\w])fetch\(/);
    });
  }

  for (const file of VETTED_TRIGGERS) {
    it(`${file} vets its endpoint before connecting`, () => {
      expect(read(file)).toMatch(/assertSafeEndpoint\(/);
    });
  }

  it("WebSocket clients open only vetted, pinned targets", () => {
    expect(read("adapters/websocket.adapter.ts")).toMatch(
      /deps\.vet \?\? vetWebSocketUrl[\s\S]*const target = await this\.#vet\([\s\S]*new WebSocket\(target\.url/,
    );
    expect(read("triggers/graphql-subscription.ts")).toMatch(
      /vetWebSocketUrl\(/,
    );
  });

  it("MCP remote transports use the guarded fetch", () => {
    const source = read("mcp/client.ts");
    expect(
      source.match(/fetch: guardedTransportFetch\(config\)/g),
    ).toHaveLength(2);
  });

  it("S3 and Azure endpoints are vetted and S3 sockets use vetted lookups", () => {
    const storage = read("plugins/builtin/storage.ts");
    expect(storage).toMatch(
      /if \(config\.endpoint\) await assertSafeResolvedUrl\(config\.endpoint, guard\)/,
    );
    expect(storage).toMatch(/requestHandler: createVettedAgents\(guard\)/);

    const file = read("plugins/builtin/file.ts");
    const s3Clients = file.match(/new S3Client\(/g)?.length ?? 0;
    expect(
      file.match(/await assertSafeResolvedUrl\(config\.endpoint, \{/g),
    ).toHaveLength(s3Clients);
    expect(file.match(/requestHandler: createVettedAgents\(/g)).toHaveLength(
      s3Clients,
    );
    expect(file.match(/await assertSafeAzureConnectionString\(/g)?.length).toBe(
      file.match(/fromConnectionString\(/g)?.length,
    );
    expect(file.match(/await assertSafeAzureAccountUrl\(/g)?.length).toBe(
      file.match(/blob\.core\.windows\.net`/g)?.length,
    );
  });

  it("the queue plugin vets every provider connection", () => {
    const queue = read("plugins/builtin/queue.ts");
    // RabbitMQ: one guarded connect helper, no direct connects
    expect(queue.match(/amqp\.connect\(/g)).toHaveLength(1);
    expect(queue).toMatch(
      /await assertSafeEndpoint\(url, guard\);[\s\S]*amqp\.connect\(url, \{ lookup: createVettingLookup\(guard\) \}\)/,
    );
    // Valkey: vetted and pinned, shared cache only for the platform org
    expect(queue).toMatch(/await vetHost\(target\.host, guard\)/);
    expect(queue).toMatch(/isPlatform && cacheClient/);
    expect(queue).not.toMatch(/"localhost"\s*,?\s*\n?\s*port/);
    // SQS: every client built from the vetted config
    expect(queue.match(/new SQSClient\(/g)?.length).toBe(
      queue.match(/new SQSClient\(\s*await sqsClientConfig\(/g)?.length,
    );
  });

  it("broker and database adapters connect through vetted sockets", () => {
    expect(read("adapters/amqp.adapter.ts")).toMatch(
      /amqplib\.connect\(this\.#config\.url, \{\s*lookup: createVettingLookup/,
    );
    expect(read("adapters/kafka.adapter.ts")).toMatch(
      /socketFactory:[\s\S]*connectVettedSocket\(/,
    );
    expect(read("adapters/cdc.adapter.ts")).toMatch(
      /stream: \(\) =>[\s\S]*connect\(\{ port, host, lookup \}\)/,
    );
    expect(read("adapters/s3.adapter.ts")).toMatch(
      /requestHandler: createVettedAgents\(/,
    );
    expect(read("adapters/sqs.adapter.ts")).toMatch(
      /requestHandler: createVettedAgents\(/,
    );
    expect(read("adapters/redis.adapter.ts")).toMatch(/pinEndpointUrl\(/);
    expect(read("adapters/mqtt.adapter.ts")).toMatch(/pinEndpointUrl\(/);
    expect(read("adapters/nats.adapter.ts")).toMatch(
      /ignoreClusterUpdates: true/,
    );
  });
});
