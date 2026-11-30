---
"@omnidotdev/vortex-worker": patch
---

Events are now only remembered as processed once their webhook deliveries and workflow runs are recorded. A routing failure is retried a few times before the event goes to the dead-letter queue, instead of the event being skipped as a duplicate for 24 hours. A retried event does not deliver a webhook or start a workflow run twice, and two worker replicas still never route the same event at the same time.
