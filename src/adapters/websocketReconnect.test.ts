/**
 * WebSocket adapter reconnect tests.
 *
 * The outbound guard re-vets the target before every reconnect. A refused
 * reconnect opens no socket and so fires no close event; the adapter must
 * schedule the next attempt itself or the trigger silently dies
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

import { WebSocketAdapter } from "./websocket.adapter";

type Listener = (event?: unknown) => void;

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 1;
  listeners = new Map<string, Listener[]>();

  url: string;
  options?: unknown;

  constructor(url: string, options?: unknown) {
    this.url = url;
    this.options = options;
    FakeSocket.instances.push(this);
  }

  addEventListener(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }

  emit(event: string) {
    for (const listener of this.listeners.get(event) ?? []) listener({});
  }

  send() {}
  close() {}
}

const waitFor = async (check: () => boolean, timeoutMs = 1000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("WebSocketAdapter reconnect", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  it("keeps reconnecting after the guard refuses a reconnect", async () => {
    let calls = 0;
    const vet = mock(async (url: string | URL) => {
      calls += 1;
      if (calls === 2) throw new Error("Blocked request to private/internal");
      return { url: String(url), headers: {} };
    });

    const adapter = new WebSocketAdapter(
      { url: "wss://stream.example.com/feed", reconnectDelayMs: 5 },
      { vet },
    );

    const started = adapter.start();
    await waitFor(() => FakeSocket.instances.length === 1);
    FakeSocket.instances[0].emit("open");
    await started;

    // The server drops the socket; the next vet refuses, the one after passes
    FakeSocket.instances[0].emit("close");
    await waitFor(() => FakeSocket.instances.length === 2);

    expect(calls).toBe(3);
    await adapter.stop();
  });

  it("schedules a single reconnect when a socket fails before opening", async () => {
    const vet = mock(async (url: string | URL) => ({
      url: String(url),
      headers: {},
    }));
    const adapter = new WebSocketAdapter(
      { url: "wss://stream.example.com/feed", reconnectDelayMs: 5 },
      { vet },
    );

    const started = adapter.start();
    await waitFor(() => FakeSocket.instances.length === 1);
    FakeSocket.instances[0].emit("open");
    await started;

    FakeSocket.instances[0].emit("close");
    await waitFor(() => FakeSocket.instances.length === 2);
    // Reconnect socket errors before opening: error and close both fire
    FakeSocket.instances[1].emit("error");
    FakeSocket.instances[1].emit("close");
    await waitFor(() => FakeSocket.instances.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 30));

    // One new socket per failure, not one per event
    expect(FakeSocket.instances.length).toBe(3);
    await adapter.stop();
  });

  it("stops reconnecting once stopped", async () => {
    const vet = mock(async () => {
      throw new Error("Blocked request to private/internal");
    });
    const adapter = new WebSocketAdapter(
      { url: "wss://stream.example.com/feed", reconnectDelayMs: 5 },
      { vet },
    );

    await expect(adapter.start()).rejects.toThrow(/private\/internal/);
    await adapter.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(vet).toHaveBeenCalledTimes(1);
  });
});
