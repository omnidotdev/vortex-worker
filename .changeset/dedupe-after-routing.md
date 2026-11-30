---
"@omnidotdev/vortex-worker": patch
---

Events are now only remembered as processed once their webhook deliveries and workflow runs are recorded. If routing fails or times out, the event goes to the dead-letter queue and a replay or redelivery is processed again instead of being skipped as a duplicate for 24 hours. Two worker replicas still never route the same event twice at the same time.
