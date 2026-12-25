---
"@omnidotdev/vortex-worker": patch
---

When Vortex gives up on a subscription delivery, the worker now emails an alert through Herald, at most once an hour per subscription. Set `ALERT_EMAIL_TO` and `ALERT_EMAIL_FROM` to turn it on.
