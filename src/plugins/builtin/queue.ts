/**
 * Built-in Queue Plugin
 *
 * Message queue operations for memory, Valkey, SQS, and RabbitMQ.
 * The Valkey provider uses the centralized client when available,
 * falling back to per-operation connections when explicit config is given.
 */

import { cacheClient } from "lib/cache";
import { VORTEX_PLATFORM_ORG_ID } from "lib/config/env.config";
import {
  assertSafeEndpoint,
  createVettedAgents,
  createVettingLookup,
  vetHost,
  vetUrl,
} from "lib/ssrf";

import type { PluginCallResult, PluginContext } from "../types";
import type { BuiltinPlugin } from "./types";

type QueueProvider = "memory" | "valkey" | "sqs" | "rabbitmq";

/** Queue message */
interface QueueMessage {
  /** Unique message ID */
  id: string;
  /** Message payload */
  payload: unknown;
  /** Message priority (higher = processed first) */
  priority: number;
  /** When message was created */
  createdAt: number;
  /** When message becomes visible */
  visibleAt: number;
  /** Receipt handle (for SQS ack/nack) */
  receiptHandle?: string;
}

/** Base queue input */
interface QueueInput {
  /** Queue name */
  queueName: string;
  /**
   * Executing workflow's org, set from the plugin context by the action
   * handlers (never from step inputs)
   */
  organizationId?: string;
  /** Queue provider */
  provider?: QueueProvider;
  /** Provider-specific configuration */
  providerConfig?: Record<string, unknown>;
}

/** Queue push input */
interface QueuePushInput extends QueueInput {
  /** Message payload */
  message: unknown;
  /** Message priority (default: 0) */
  priority?: number;
  /** Delay before message is visible in ms (default: 0) */
  delayMs?: number;
}

/** Queue pull input */
interface QueuePullInput extends QueueInput {
  /** Timeout in ms for blocking pull */
  timeoutMs?: number;
  /** Visibility timeout for message (SQS) */
  visibilityTimeoutMs?: number;
}

/** Queue ack/nack input */
interface QueueAckInput extends QueueInput {
  /** Message ID or receipt handle */
  messageId: string;
}

// Provider implementations

interface QueueProviderImpl {
  push(input: QueuePushInput): Promise<PluginCallResult>;
  pull(input: QueuePullInput): Promise<PluginCallResult>;
  peek(input: QueuePullInput): Promise<PluginCallResult>;
  ack(input: QueueAckInput): Promise<PluginCallResult>;
  nack(input: QueueAckInput): Promise<PluginCallResult>;
  length(input: QueueInput): Promise<PluginCallResult>;
}

// Memory provider

const memoryQueues = new Map<string, QueueMessage[]>();

/** Memory queues are per org: the worker process is shared by every org */
const memoryKey = (input: QueueInput): string =>
  `${input.organizationId ?? ""}\u0000${input.queueName}`;

const memoryProvider: QueueProviderImpl = {
  async push(input) {
    const startTime = performance.now();
    try {
      const { queueName, message, priority = 0, delayMs = 0 } = input;
      const key = memoryKey(input);

      if (!memoryQueues.has(key)) {
        memoryQueues.set(key, []);
      }

      const queue = memoryQueues.get(key)!;

      const queueMessage: QueueMessage = {
        id: `msg_${crypto.randomUUID()}`,
        payload: message,
        priority,
        createdAt: Date.now(),
        visibleAt: Date.now() + delayMs,
      };

      const insertIndex = queue.findIndex((m) => m.priority < priority);
      if (insertIndex === -1) {
        queue.push(queueMessage);
      } else {
        queue.splice(insertIndex, 0, queueMessage);
      }

      return {
        success: true,
        output: {
          messageId: queueMessage.id,
          queueName,
          queueLength: queue.length,
        },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async pull(input) {
    const startTime = performance.now();
    try {
      const queue = memoryQueues.get(memoryKey(input));

      if (!queue || queue.length === 0) {
        return {
          success: true,
          output: { message: null, queueLength: 0 },
          durationMs: performance.now() - startTime,
        };
      }

      const now = Date.now();
      const visibleIndex = queue.findIndex((m) => m.visibleAt <= now);

      if (visibleIndex === -1) {
        return {
          success: true,
          output: { message: null, queueLength: queue.length },
          durationMs: performance.now() - startTime,
        };
      }

      const [message] = queue.splice(visibleIndex, 1);

      return {
        success: true,
        output: {
          message: message.payload,
          messageId: message.id,
          queueLength: queue.length,
        },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async peek(input) {
    const startTime = performance.now();
    try {
      const queue = memoryQueues.get(memoryKey(input));

      if (!queue || queue.length === 0) {
        return {
          success: true,
          output: { message: null, queueLength: 0 },
          durationMs: performance.now() - startTime,
        };
      }

      const now = Date.now();
      const message = queue.find((m) => m.visibleAt <= now);

      return {
        success: true,
        output: {
          message: message?.payload ?? null,
          messageId: message?.id,
          queueLength: queue.length,
        },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async ack(_input) {
    const startTime = performance.now();
    // Memory queue auto-acks on pull
    return {
      success: true,
      output: { acknowledged: true },
      durationMs: performance.now() - startTime,
    };
  },

  async nack(_input) {
    const startTime = performance.now();
    // Memory queue doesn't support nack - message is already removed
    return {
      success: true,
      output: {
        acknowledged: false,
        note: "Memory queue does not support nack",
      },
      durationMs: performance.now() - startTime,
    };
  },

  async length(input) {
    const startTime = performance.now();
    const queue = memoryQueues.get(memoryKey(input));
    return {
      success: true,
      output: { length: queue?.length ?? 0 },
      durationMs: performance.now() - startTime,
    };
  },
};

// Valkey provider

interface ValkeyConfig {
  url?: string;
  host?: string;
  port?: number;
  password?: string;
  db?: number;
}

/**
 * Get a cache client for queue operations.
 *
 * The worker's shared cache holds every org's keys under `queue:<name>`, so
 * only the platform org may use it. Every other org must name its own Valkey,
 * whose host is vetted and pinned: the client connects (and reconnects) to the
 * vetted IP, so a later DNS change cannot retarget it
 */
async function getCacheForQueue(
  config: ValkeyConfig | undefined,
  organizationId: string | undefined,
): Promise<{
  // biome-ignore lint/suspicious/noExplicitAny: iovalkey types vary
  client: any;
  needsCleanup: boolean;
}> {
  const guard = { organizationId };

  if (!config?.url && !config?.host) {
    const isPlatform =
      !!organizationId && organizationId === VORTEX_PLATFORM_ORG_ID;
    if (isPlatform && cacheClient && !config?.password) {
      return { client: cacheClient, needsCleanup: false };
    }
    throw new Error("Valkey queue requires a url or host in providerConfig");
  }

  let target: {
    host: string;
    port: number;
    username?: string;
    password?: string;
    db: number;
    tls: boolean;
  };
  if (config.url) {
    const url = new URL(config.url);
    if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
      throw new Error("Valkey url must use redis:// or rediss://");
    }
    target = {
      host: url.hostname,
      port: Number(url.port) || 6379,
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password
        ? decodeURIComponent(url.password)
        : config.password,
      db: Number(url.pathname.slice(1)) || config.db || 0,
      tls: url.protocol === "rediss:",
    };
  } else {
    target = {
      host: config.host as string,
      port: config.port ?? 6379,
      password: config.password,
      db: config.db ?? 0,
      tls: false,
    };
  }

  // Outbound guard: refuse internal hosts, then pin to the vetted IP
  const vetted = await vetHost(target.host, guard);

  const { Redis } = await import("iovalkey");
  const client = new Redis({
    host: vetted.address ?? vetted.hostname,
    port: target.port,
    username: target.username,
    password: target.password,
    db: target.db,
    ...(target.tls && { tls: { servername: vetted.hostname } }),
  });

  return { client, needsCleanup: true };
}

const valkeyProvider: QueueProviderImpl = {
  async push(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as ValkeyConfig | undefined;
      const { client, needsCleanup } = await getCacheForQueue(
        config,
        input.organizationId,
      );

      try {
        const messageId = `msg_${crypto.randomUUID()}`;
        const message = {
          id: messageId,
          payload: input.message,
          priority: input.priority ?? 0,
          createdAt: Date.now(),
        };

        const score = input.delayMs
          ? Date.now() + input.delayMs
          : Date.now() - (input.priority ?? 0) * 1000000;

        await client.zadd(
          `queue:${input.queueName}`,
          score,
          JSON.stringify(message),
        );

        const length = await client.zcard(`queue:${input.queueName}`);

        return {
          success: true,
          output: {
            messageId,
            queueName: input.queueName,
            queueLength: length,
          },
          durationMs: performance.now() - startTime,
        };
      } finally {
        if (needsCleanup) await client.quit();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async pull(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as ValkeyConfig | undefined;
      const { client, needsCleanup } = await getCacheForQueue(
        config,
        input.organizationId,
      );

      try {
        const now = Date.now();
        const results = await client.zrangebyscore(
          `queue:${input.queueName}`,
          "-inf",
          now,
          "LIMIT",
          0,
          1,
        );

        if (results.length === 0) {
          const length = await client.zcard(`queue:${input.queueName}`);
          return {
            success: true,
            output: { message: null, queueLength: length },
            durationMs: performance.now() - startTime,
          };
        }

        const messageStr = results[0];
        await client.zrem(`queue:${input.queueName}`, messageStr);

        const message = JSON.parse(messageStr) as {
          id: string;
          payload: unknown;
        };
        const length = await client.zcard(`queue:${input.queueName}`);

        return {
          success: true,
          output: {
            message: message.payload,
            messageId: message.id,
            queueLength: length,
          },
          durationMs: performance.now() - startTime,
        };
      } finally {
        if (needsCleanup) await client.quit();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async peek(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as ValkeyConfig | undefined;
      const { client, needsCleanup } = await getCacheForQueue(
        config,
        input.organizationId,
      );

      try {
        const now = Date.now();
        const results = await client.zrangebyscore(
          `queue:${input.queueName}`,
          "-inf",
          now,
          "LIMIT",
          0,
          1,
        );

        const length = await client.zcard(`queue:${input.queueName}`);

        if (results.length === 0) {
          return {
            success: true,
            output: { message: null, queueLength: length },
            durationMs: performance.now() - startTime,
          };
        }

        const message = JSON.parse(results[0]) as {
          id: string;
          payload: unknown;
        };

        return {
          success: true,
          output: {
            message: message.payload,
            messageId: message.id,
            queueLength: length,
          },
          durationMs: performance.now() - startTime,
        };
      } finally {
        if (needsCleanup) await client.quit();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async ack(_input) {
    const startTime = performance.now();
    // Valkey queue auto-acks on pull (message is removed)
    return {
      success: true,
      output: { acknowledged: true },
      durationMs: performance.now() - startTime,
    };
  },

  async nack(_input) {
    const startTime = performance.now();
    return {
      success: true,
      output: {
        acknowledged: false,
        note: "Valkey queue does not support nack",
      },
      durationMs: performance.now() - startTime,
    };
  },

  async length(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as ValkeyConfig | undefined;
      const { client, needsCleanup } = await getCacheForQueue(
        config,
        input.organizationId,
      );

      try {
        const length = await client.zcard(`queue:${input.queueName}`);
        return {
          success: true,
          output: { length },
          durationMs: performance.now() - startTime,
        };
      } finally {
        if (needsCleanup) await client.quit();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },
};

// SQS provider

interface SQSConfig {
  queueUrl?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

/**
 * SQS client config with the outbound guard applied. The SDK sends to the
 * queue URL's host (`useQueueUrlAsEndpoint`), so that URL is vetted, and the
 * SDK's sockets connect only to vetted addresses
 */
const sqsClientConfig = async (
  config: SQSConfig,
  queueUrl: string,
  organizationId: string | undefined,
) => {
  const guard = { organizationId };
  await vetUrl(queueUrl, guard);
  return {
    region: config.region ?? "us-east-1",
    requestHandler: createVettedAgents(guard),
    ...(config.accessKeyId &&
      config.secretAccessKey && {
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      }),
  };
};

// Track receipt handles for ack/nack
const sqsReceiptHandles = new Map<string, string>();

const sqsProvider: QueueProviderImpl = {
  async push(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as SQSConfig | undefined;
      if (!config?.queueUrl) {
        return {
          success: false,
          error: "SQS queueUrl is required in providerConfig",
          durationMs: performance.now() - startTime,
        };
      }

      const { SQSClient, SendMessageCommand } = await import(
        "@aws-sdk/client-sqs"
      );

      const client = new SQSClient(
        await sqsClientConfig(config, config.queueUrl, input.organizationId),
      );

      const result = await client.send(
        new SendMessageCommand({
          QueueUrl: config.queueUrl,
          MessageBody: JSON.stringify(input.message),
          DelaySeconds: input.delayMs ? Math.floor(input.delayMs / 1000) : 0,
        }),
      );

      return {
        success: true,
        output: {
          messageId: result.MessageId,
          queueName: input.queueName,
        },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async pull(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as SQSConfig | undefined;
      if (!config?.queueUrl) {
        return {
          success: false,
          error: "SQS queueUrl is required in providerConfig",
          durationMs: performance.now() - startTime,
        };
      }

      const { SQSClient, ReceiveMessageCommand } = await import(
        "@aws-sdk/client-sqs"
      );

      const client = new SQSClient(
        await sqsClientConfig(config, config.queueUrl, input.organizationId),
      );

      const result = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: config.queueUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: input.timeoutMs
            ? Math.floor(input.timeoutMs / 1000)
            : 0,
          VisibilityTimeout: input.visibilityTimeoutMs
            ? Math.floor(input.visibilityTimeoutMs / 1000)
            : 30,
        }),
      );

      if (!result.Messages || result.Messages.length === 0) {
        return {
          success: true,
          output: { message: null },
          durationMs: performance.now() - startTime,
        };
      }

      const sqsMessage = result.Messages[0];
      const messageId = sqsMessage.MessageId!;

      // Store receipt handle for ack/nack
      if (sqsMessage.ReceiptHandle) {
        sqsReceiptHandles.set(messageId, sqsMessage.ReceiptHandle);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(sqsMessage.Body ?? "null");
      } catch {
        payload = sqsMessage.Body;
      }

      return {
        success: true,
        output: {
          message: payload,
          messageId,
          receiptHandle: sqsMessage.ReceiptHandle,
        },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async peek(input) {
    // SQS doesn't support true peek - receiving makes message invisible
    return sqsProvider.pull({
      ...input,
      visibilityTimeoutMs: 0,
    });
  },

  async ack(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as SQSConfig | undefined;
      if (!config?.queueUrl) {
        return {
          success: false,
          error: "SQS queueUrl is required in providerConfig",
          durationMs: performance.now() - startTime,
        };
      }

      const receiptHandle =
        sqsReceiptHandles.get(input.messageId) ?? input.messageId;

      const { SQSClient, DeleteMessageCommand } = await import(
        "@aws-sdk/client-sqs"
      );

      const client = new SQSClient(
        await sqsClientConfig(config, config.queueUrl, input.organizationId),
      );

      await client.send(
        new DeleteMessageCommand({
          QueueUrl: config.queueUrl,
          ReceiptHandle: receiptHandle,
        }),
      );

      sqsReceiptHandles.delete(input.messageId);

      return {
        success: true,
        output: { acknowledged: true },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async nack(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as SQSConfig | undefined;
      if (!config?.queueUrl) {
        return {
          success: false,
          error: "SQS queueUrl is required in providerConfig",
          durationMs: performance.now() - startTime,
        };
      }

      const receiptHandle =
        sqsReceiptHandles.get(input.messageId) ?? input.messageId;

      const { SQSClient, ChangeMessageVisibilityCommand } = await import(
        "@aws-sdk/client-sqs"
      );

      const client = new SQSClient(
        await sqsClientConfig(config, config.queueUrl, input.organizationId),
      );

      // Set visibility to 0 to make message immediately visible again
      await client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: config.queueUrl,
          ReceiptHandle: receiptHandle,
          VisibilityTimeout: 0,
        }),
      );

      sqsReceiptHandles.delete(input.messageId);

      return {
        success: true,
        output: { acknowledged: false, requeued: true },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async length(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as SQSConfig | undefined;
      if (!config?.queueUrl) {
        return {
          success: false,
          error: "SQS queueUrl is required in providerConfig",
          durationMs: performance.now() - startTime,
        };
      }

      const { SQSClient, GetQueueAttributesCommand } = await import(
        "@aws-sdk/client-sqs"
      );

      const client = new SQSClient(
        await sqsClientConfig(config, config.queueUrl, input.organizationId),
      );

      const result = await client.send(
        new GetQueueAttributesCommand({
          QueueUrl: config.queueUrl,
          AttributeNames: ["ApproximateNumberOfMessages"],
        }),
      );

      const length = Number.parseInt(
        result.Attributes?.ApproximateNumberOfMessages ?? "0",
        10,
      );

      return {
        success: true,
        output: { length },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },
};

// RabbitMQ provider

interface RabbitMQConfig {
  url?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  vhost?: string;
}

/**
 * Connect to a workflow's RabbitMQ with the outbound guard applied: the
 * broker host is vetted (an unset host defaults to localhost, which is
 * refused) and the socket connects only to a vetted address
 */
const connectRabbitMQ = async (
  config: RabbitMQConfig | undefined,
  organizationId: string | undefined,
) => {
  const guard = { organizationId };
  const url =
    config?.url ??
    `amqp://${encodeURIComponent(config?.username ?? "guest")}:${encodeURIComponent(config?.password ?? "guest")}@${config?.host ?? "localhost"}:${config?.port ?? 5672}/${config?.vhost ?? ""}`;

  await assertSafeEndpoint(url, guard);

  const amqp = await import("amqplib");
  return amqp.connect(url, { lookup: createVettingLookup(guard) });
};

const rabbitmqProvider: QueueProviderImpl = {
  async push(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as RabbitMQConfig | undefined;
      const connection = await connectRabbitMQ(config, input.organizationId);
      const channel = await connection.createChannel();

      try {
        await channel.assertQueue(input.queueName, { durable: true });

        const messageId = `msg_${crypto.randomUUID()}`;

        channel.sendToQueue(
          input.queueName,
          Buffer.from(JSON.stringify(input.message)),
          {
            persistent: true,
            messageId,
            priority: input.priority,
          },
        );

        return {
          success: true,
          output: { messageId, queueName: input.queueName },
          durationMs: performance.now() - startTime,
        };
      } finally {
        await channel.close();
        await connection.close();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async pull(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as RabbitMQConfig | undefined;
      const connection = await connectRabbitMQ(config, input.organizationId);
      const channel = await connection.createChannel();

      try {
        await channel.assertQueue(input.queueName, { durable: true });

        const message = await channel.get(input.queueName, { noAck: false });

        if (!message) {
          return {
            success: true,
            output: { message: null },
            durationMs: performance.now() - startTime,
          };
        }

        let payload: unknown;
        try {
          payload = JSON.parse(message.content.toString());
        } catch {
          payload = message.content.toString();
        }

        // Store delivery tag for ack/nack (using messageId as key)
        const messageId =
          message.properties.messageId ?? `tag_${message.fields.deliveryTag}`;

        return {
          success: true,
          output: {
            message: payload,
            messageId,
            deliveryTag: message.fields.deliveryTag,
          },
          durationMs: performance.now() - startTime,
        };
      } finally {
        await channel.close();
        await connection.close();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async peek(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as RabbitMQConfig | undefined;
      const connection = await connectRabbitMQ(config, input.organizationId);
      const channel = await connection.createChannel();

      try {
        await channel.assertQueue(input.queueName, { durable: true });

        // Get without auto-ack, then nack to put back
        const message = await channel.get(input.queueName, { noAck: false });

        if (!message) {
          return {
            success: true,
            output: { message: null },
            durationMs: performance.now() - startTime,
          };
        }

        let payload: unknown;
        try {
          payload = JSON.parse(message.content.toString());
        } catch {
          payload = message.content.toString();
        }

        // Nack to put message back at front of queue
        channel.nack(message, false, true);

        return {
          success: true,
          output: {
            message: payload,
            messageId: message.properties.messageId,
          },
          durationMs: performance.now() - startTime,
        };
      } finally {
        await channel.close();
        await connection.close();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async ack(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as RabbitMQConfig | undefined;
      const connection = await connectRabbitMQ(config, input.organizationId);
      const channel = await connection.createChannel();

      try {
        // RabbitMQ requires the channel that received the message to ack it
        // This is a limitation - in practice, ack should be called immediately after pull
        return {
          success: true,
          output: {
            acknowledged: true,
            note: "RabbitMQ ack should be called on same channel as pull",
          },
          durationMs: performance.now() - startTime,
        };
      } finally {
        await channel.close();
        await connection.close();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async nack(_input) {
    const startTime = performance.now();
    try {
      return {
        success: true,
        output: {
          acknowledged: false,
          note: "RabbitMQ nack should be called on same channel as pull",
        },
        durationMs: performance.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },

  async length(input) {
    const startTime = performance.now();
    try {
      const config = input.providerConfig as RabbitMQConfig | undefined;
      const connection = await connectRabbitMQ(config, input.organizationId);
      const channel = await connection.createChannel();

      try {
        const result = await channel.assertQueue(input.queueName, {
          durable: true,
        });

        return {
          success: true,
          output: { length: result.messageCount },
          durationMs: performance.now() - startTime,
        };
      } finally {
        await channel.close();
        await connection.close();
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startTime,
      };
    }
  },
};

// Provider registry

const providers: Record<QueueProvider, QueueProviderImpl> = {
  memory: memoryProvider,
  valkey: valkeyProvider,
  sqs: sqsProvider,
  rabbitmq: rabbitmqProvider,
};

const getProvider = (providerName?: QueueProvider): QueueProviderImpl => {
  return providers[providerName ?? "memory"];
};

// Action handlers

/** Step inputs plus the executing org, which a step can never override */
const withOrg = <T extends QueueInput>(
  inputs: Record<string, unknown>,
  context?: PluginContext,
): T => ({ ...inputs, organizationId: context?.organizationId }) as T;

const push = async (
  inputs: Record<string, unknown>,
  context?: PluginContext,
): Promise<PluginCallResult> => {
  const input = withOrg<QueuePushInput>(inputs, context);
  if (!input.queueName) {
    return { success: false, error: "Queue name is required", durationMs: 0 };
  }
  return getProvider(input.provider).push(input);
};

const pull = async (
  inputs: Record<string, unknown>,
  context?: PluginContext,
): Promise<PluginCallResult> => {
  const input = withOrg<QueuePullInput>(inputs, context);
  if (!input.queueName) {
    return { success: false, error: "Queue name is required", durationMs: 0 };
  }
  return getProvider(input.provider).pull(input);
};

const peek = async (
  inputs: Record<string, unknown>,
  context?: PluginContext,
): Promise<PluginCallResult> => {
  const input = withOrg<QueuePullInput>(inputs, context);
  if (!input.queueName) {
    return { success: false, error: "Queue name is required", durationMs: 0 };
  }
  return getProvider(input.provider).peek(input);
};

const ack = async (
  inputs: Record<string, unknown>,
  context?: PluginContext,
): Promise<PluginCallResult> => {
  const input = withOrg<QueueAckInput>(inputs, context);
  if (!input.queueName) {
    return { success: false, error: "Queue name is required", durationMs: 0 };
  }
  if (!input.messageId) {
    return { success: false, error: "Message ID is required", durationMs: 0 };
  }
  return getProvider(input.provider).ack(input);
};

const nack = async (
  inputs: Record<string, unknown>,
  context?: PluginContext,
): Promise<PluginCallResult> => {
  const input = withOrg<QueueAckInput>(inputs, context);
  if (!input.queueName) {
    return { success: false, error: "Queue name is required", durationMs: 0 };
  }
  if (!input.messageId) {
    return { success: false, error: "Message ID is required", durationMs: 0 };
  }
  return getProvider(input.provider).nack(input);
};

const length = async (
  inputs: Record<string, unknown>,
  context?: PluginContext,
): Promise<PluginCallResult> => {
  const input = withOrg<QueueInput>(inputs, context);
  if (!input.queueName) {
    return { success: false, error: "Queue name is required", durationMs: 0 };
  }
  return getProvider(input.provider).length(input);
};

/**
 * Queue built-in plugin definition.
 */
export const queuePlugin: BuiltinPlugin = {
  id: "builtin:queue",
  name: "Queue",
  description: "Message queue operations (memory, Valkey, SQS, RabbitMQ)",
  actions: {
    push: {
      name: "push",
      description: "Push message to queue",
      handler: push,
    },
    pull: {
      name: "pull",
      description: "Pull message from queue",
      handler: pull,
    },
    peek: {
      name: "peek",
      description: "Peek at next message without removing",
      handler: peek,
    },
    ack: {
      name: "ack",
      description: "Acknowledge message processing completed",
      handler: ack,
    },
    nack: {
      name: "nack",
      description: "Negative acknowledge - requeue message",
      handler: nack,
    },
    length: {
      name: "length",
      description: "Get queue length",
      handler: length,
    },
  },
};
