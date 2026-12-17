<div align="center">

# Vortex Worker

DSL executor and workflow engine for Vortex

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE.md)

</div>

Execution engine for [Vortex](https://github.com/omnidotdev/vortex), interpreting the workflow DSL on pluggable backends (Hatchet, Temporal, or local). Handles trigger adapters, step execution, saga coordination, CloudEvents emission, and durable retries.

## Setup

```sh
cp .env.local.template .env.local   # fill in values
bun i
bun dev
```

Or run `tilt up` from the [metarepo](https://github.com/omnidotdev/vortex). The worker connects to the configured execution backend (`VORTEX_EXECUTOR`, defaults to `hatchet`) and begins processing workflow events. Only `DATABASE_URL` plus the backend token are required; every other integration in `.env.local.template` degrades gracefully when unset.

## Commands

| Command | Description |
|---------|-------------|
| `bun dev` | Start dev server (watch mode) |
| `bun build` | Build for production |
| `bun start` | Run the production build |
| `bun test` | Run all tests |
| `bun test:integration` | Run integration tests only |
| `bun test:watch` | Run tests in watch mode |
| `bun test:coverage` | Run tests with coverage |
| `bun check` | Lint and format check with Biome |
| `bun format` | Auto-format with Biome |
| `bun knip` | Detect dead code and unused dependencies |

## Diagnostics

- **Executor backend**: `VORTEX_EXECUTOR` selects `hatchet` (default), `temporal`, or `local`. `local` runs in-process, useful for tests and offline development.
- **Health probes**: the health worker listens on `HEALTH_PORT` (default `8080`) and serves `GET /health` (liveness) and `GET /ready` (readiness); the internal API server runs on `HEALTH_PORT + 1` (`8081`) for `/push-event`.
- **Code steps**: a code step runs in the QuickJS/Extism WASM isolate (`src/sandbox/extism.ts`) unless it is a platform-org step that asks for `native` (in-process, with `fetch`); the legacy `worker` sandbox is an alias for the isolate. That isolate needs WASI, which Extism's Bun build does not provide, so it cannot start under Bun today. The worker checks once (`src/sandbox/wasmAvailability.ts`), warns at boot, and fails such a step at once with `SandboxUnavailableError`, logged and sent to Sentry, instead of letting it run to its timeout. Platform system workflows therefore use `native` for every code step. Tests mock the Extism runtime (see `src/__tests__/integration/setup.ts`), except one that starts the real isolate in a child process.
- **Outbound requests**: every target a workflow, trigger, event subscription, plugin, or MCP server can choose goes through the outbound guard (`src/lib/ssrf.ts`). Only `http`/`https` (or `ws`/`wss` for sockets) are allowed; the host is resolved and refused if any address is loopback, private (RFC1918), CGNAT, link-local (including cloud metadata `169.254.169.254`), multicast, an IPv6 loopback/ULA/link-local address, or an IPv4-mapped form of those, and cluster names (`localhost`, `*.svc`, `*.cluster.local`, `*.local`, `*.internal`, single-label names) are refused outright. HTTP and WebSocket connections are pinned to the vetted IP and redirects are followed manually (max 5) with every hop re-checked. Broker, database, and storage endpoints are vetted before connecting, and where the client allows it every connection (including reconnects) is re-vetted or pinned: RabbitMQ, Kafka (including brokers a cluster advertises), Postgres CDC, and the AWS SDK (S3, SQS) connect through a vetting DNS lookup, and Redis/Valkey and MQTT (TCP/TLS) are pinned to the vetted IP. NATS, gRPC, MQTT over WebSockets, Azure Blob, SSH/FTP, and connector pieces open their own sockets, so their targets are vetted before connecting but not pinned (NATS also ignores servers a cluster gossips). Hosts written in non-canonical IPv4 forms (`012.0.0.1`, `0x7f.1`) are judged by what the system resolver turns them into. `VORTEX_INTERNAL_HOST_WHITELIST` (comma-separated exact hostnames) lets platform-org workflows and subscriptions reach specific in-cluster services; it never applies to other workspaces.
- **Logging**: set `LOG_LEVEL` (e.g. `debug`) for verbose output. Optional Sentry (`SENTRY_DSN`) and OpenTelemetry (`OTEL_EXPORTER_OTLP_ENDPOINT`) exporters activate only when configured.

## Documentation

For detailed documentation, visit [omni.dev/products/vortex](https://omni.dev/products/vortex).

## License

The code in this repository is licensed under Apache 2.0, &copy; [Omni LLC](https://omni.dev). See [LICENSE.md](LICENSE.md) for more information.
