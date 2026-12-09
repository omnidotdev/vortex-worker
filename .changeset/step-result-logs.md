---
"@omnidotdev/vortex-worker": patch
---

Workflow step results are no longer written to the worker's logs, since they can contain customer data such as member email addresses. Results are still kept in each run's history.
