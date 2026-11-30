---
"@omnidotdev/vortex-worker": patch
---

Webhook subscriptions that use a payload transform now record their deliveries, so failed deliveries are retried with backoff and dead-lettered instead of being silently dropped. Each attempt carries stable `X-Vortex-Event-Id` and `X-Vortex-Delivery-Id` headers for receiver dedupe.
