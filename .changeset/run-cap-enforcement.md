---
"@omnidotdev/vortex-worker": patch
---

Enforce the workspace's monthly run cap on every run the worker starts

Every trigger runner (Kafka, MQTT, SSE, WebSocket, Redis, NATS, AMQP, SQS, gRPC, CDC, S3, polling, GraphQL subscription), the schedule flusher, the event router (single and batched dispatch), and subworkflow starts now admit each run through one shared check before inserting it. The check counts the run in vortex-api's durable `usage_counter` against the workspace's `max_executions_per_month` entitlement, resolved with the same never-unlimited semantics as vortex-api (no billing account is the free tier, an Aether outage keeps the last plan seen). Previously these paths started runs with no cap at all.

At the cap the run is skipped and the refusal is made visible: a terminal `cancelled` run carrying a "Run limit reached" message is written to the workflow's run history (at most once per workflow per hour), the refusal is logged, and it is reported to Aether as `rejected_executions`. A subworkflow refused at the cap fails its step with the same message. Self-hosted deployments without `BILLING_API_URL` stay uncapped.

The counter table ships with vortex-api; until that migration has run, the worker enforces the cap from this month's run history instead, so deploy order does not matter.
