---
"@omnidotdev/vortex-worker": patch
---

Hardened outbound requests from workflows, triggers, event subscriptions, plugins, and MCP servers: targets on internal or private networks are refused, connections are pinned to the checked address, and every redirect is re-checked. Broker, database, queue, and storage connections are checked on every connect. Subworkflow and stored Rivet graph steps now only use the workspace's own workflows and graphs, Redis triggers and Valkey queue steps must name their own server, and in-memory queues are kept per workspace. The unused internal step-execution endpoint was removed.
