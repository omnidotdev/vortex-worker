import logger from "lib/logger";
import { vetWebSocketUrl } from "lib/ssrf";

import type { EventAdapter, NormalizedEvent } from "./types";

type WebSocketAdapterConfig = {
  url: string;
  /** Org that owns the WebSocket workflow, for the outbound guard */
  organizationId?: string;
  messageFormat?: "json" | "text";
  heartbeatIntervalMs?: number;
  authHeaders?: Record<string, string>;
  initMessage?: unknown;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
};

export class WebSocketAdapter implements EventAdapter {
  name = "websocket";
  source = "websocket";

  private ws: WebSocket | null = null;
  private handler: ((event: NormalizedEvent) => Promise<void>) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private reconnectAttempts = 0;

  #config: Required<
    Omit<
      WebSocketAdapterConfig,
      "authHeaders" | "initMessage" | "organizationId"
    >
  > & {
    organizationId?: string;
    authHeaders?: Record<string, string>;
    initMessage?: unknown;
  };

  /** Outbound guard, injectable for tests */
  #vet: typeof vetWebSocketUrl;

  constructor(
    config: WebSocketAdapterConfig,
    deps: { vet?: typeof vetWebSocketUrl } = {},
  ) {
    this.#vet = deps.vet ?? vetWebSocketUrl;
    this.#config = {
      url: config.url,
      organizationId: config.organizationId,
      messageFormat: config.messageFormat ?? "json",
      heartbeatIntervalMs: config.heartbeatIntervalMs ?? 30_000,
      authHeaders: config.authHeaders,
      initMessage: config.initMessage,
      reconnectDelayMs: config.reconnectDelayMs ?? 5_000,
      maxReconnectAttempts: config.maxReconnectAttempts ?? Infinity,
    };
  }

  onEvent(handler: (event: NormalizedEvent) => Promise<void>): void {
    this.handler = handler;
  }

  async start(): Promise<void> {
    this.running = true;
    this.reconnectAttempts = 0;
    return this.#connect();
  }

  async #connect(): Promise<void> {
    // Outbound guard on every (re)connect: the resolved address is vetted and
    // the socket pinned to it (Host and TLS SNI keep the original name)
    const target = await this.#vet(this.#config.url, {
      organizationId: this.#config.organizationId,
    });

    return new Promise((resolve, reject) => {
      try {
        // Bun's WebSocket accepts headers and tls in the second arg at
        // runtime, but the TS type only allows string | string[], so we cast
        this.ws = new WebSocket(target.url, {
          headers: { ...this.#config.authHeaders, ...target.headers },
          ...(target.tls && { tls: target.tls }),
        } as unknown as string);

        this.ws.addEventListener("open", () => {
          this.reconnectAttempts = 0;

          // Send init message if configured
          if (this.#config.initMessage) {
            this.ws!.send(JSON.stringify(this.#config.initMessage));
          }

          // Start heartbeat
          this.heartbeatTimer = setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
              this.ws.send(JSON.stringify({ type: "ping" }));
            }
          }, this.#config.heartbeatIntervalMs);

          resolve();
        });

        this.ws.addEventListener("message", (event) => {
          if (!this.handler) return;

          let data: unknown;
          if (this.#config.messageFormat === "json") {
            try {
              data = JSON.parse(event.data as string);
            } catch {
              data = event.data;
            }
          } else {
            data = event.data;
          }

          const normalizedEvent: NormalizedEvent = {
            source: `websocket:${this.#config.url}`,
            type: "websocket.message",
            data,
            metadata: {
              idempotencyKey: `ws-${this.#config.url}-${crypto.randomUUID()}`,
              timestamp: new Date(),
            },
          };

          this.handler(normalizedEvent).catch((err) => {
            logger.error("WebSocket event handler failed", {
              url: this.#config.url,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        });

        this.ws.addEventListener("error", (event) => {
          reject(new Error(`WebSocket error: ${String(event)}`));
        });

        this.ws.addEventListener("close", () => {
          this.#clearHeartbeat();

          this.#scheduleReconnect();
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Schedule one reconnect attempt. A failed attempt (the guard refusing the
   * target, or the socket failing before it opens, which fires no close)
   * schedules the next one, so a transient refusal cannot kill the trigger
   */
  #scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    if (this.reconnectAttempts >= this.#config.maxReconnectAttempts) return;

    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.#connect().catch((err) => {
        logger.error("WebSocket reconnect failed", {
          url: this.#config.url,
          attempt: this.reconnectAttempts,
          error: err instanceof Error ? err.message : String(err),
        });
        this.#scheduleReconnect();
      });
    }, this.#config.reconnectDelayMs);
  }

  #clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.#clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
