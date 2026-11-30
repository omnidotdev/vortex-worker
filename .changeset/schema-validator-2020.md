---
"@omnidotdev/vortex-worker": patch
---

Event schema validation now compiles the registered JSON Schema draft 2020-12 schemas (previously they failed to compile), picks the dialect from each schema's `$schema`, and recompiles a schema when it changes instead of serving a stale copy until restart.
