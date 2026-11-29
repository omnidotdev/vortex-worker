import mqtt from "mqtt";

import logger from "lib/logger";
import { assertSafeEndpoint, pinEndpointUrl } from "lib/ssrf";

import type { MqttClient } from "mqtt";
import type { EventAdapter, NormalizedEvent } from "./types";

/** Broker protocols mqtt.js opens as plain TCP/TLS sockets */
const PINNABLE_MQTT_PROTOCOLS = new Set([
  "mqtt:",
  "mqtts:",
  "tcp:",
  "ssl:",
  "tls:",
]);

export class MqttAdapter implements EventAdapter {
  name = "mqtt";
  source = "mqtt";

  private client: MqttClient | null = null;
  private handler: ((event: NormalizedEvent) => Promise<void>) | null = null;

  #config: {
    brokerUrl: string;
    organizationId?: string;
    topic: string;
    clientId?: string;
    username?: string;
    password?: string;
    qos?: 0 | 1 | 2;
    cleanSession?: boolean;
  };

  constructor(config: {
    brokerUrl: string;
    /** Org that owns the trigger, for the outbound guard */
    organizationId?: string;

    topic: string;
    clientId?: string;
    username?: string;
    password?: string;
    qos?: 0 | 1 | 2;
    cleanSession?: boolean;
  }) {
    this.#config = config;
  }

  onEvent(handler: (event: NormalizedEvent) => Promise<void>): void {
    this.handler = handler;
  }

  async start(): Promise<void> {
    // Outbound guard: TCP/TLS brokers are pinned to the vetted IP, so the
    // client's automatic reconnects cannot be retargeted by DNS. WebSocket
    // brokers (ws/wss) are vetted only: mqtt.js opens those itself
    const guard = { organizationId: this.#config.organizationId };
    const protocol = new URL(this.#config.brokerUrl).protocol;
    let pin: { url: string; servername?: string };
    if (PINNABLE_MQTT_PROTOCOLS.has(protocol)) {
      pin = await pinEndpointUrl(this.#config.brokerUrl, guard);
    } else {
      await assertSafeEndpoint(this.#config.brokerUrl, guard);
      pin = { url: this.#config.brokerUrl };
    }

    return new Promise((resolve, reject) => {
      this.client = mqtt.connect(pin.url, {
        ...(pin.servername && { servername: pin.servername }),
        clientId: this.#config.clientId,
        username: this.#config.username,
        password: this.#config.password,
        clean: this.#config.cleanSession ?? true,
      });

      this.client.once("connect", () => {
        this.client!.subscribe(
          this.#config.topic,
          { qos: this.#config.qos ?? 0 },
          (err) => {
            if (err) {
              reject(err);
              return;
            }
            resolve();
          },
        );
      });

      this.client.once("error", reject);

      this.client.on("message", (topic, payload, packet) => {
        if (!this.handler) return;

        let data: unknown;
        try {
          data = JSON.parse(payload.toString());
        } catch {
          data = payload.toString();
        }

        const event: NormalizedEvent = {
          source: `mqtt:${topic}`,
          type: "mqtt.message",
          data,
          metadata: {
            idempotencyKey: `mqtt-${topic}-${crypto.randomUUID()}`,
            timestamp: new Date(),
            raw: { topic, qos: packet.qos },
          },
        };

        this.handler(event).catch((err) => {
          logger.error("MQTT event handler failed", {
            topic,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.client) {
        resolve();
        return;
      }
      this.client.end(false, {}, () => resolve());
    });
  }
}
