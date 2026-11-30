---
"@omnidotdev/vortex-worker": minor
---

Sign every subscription delivery with a timestamp too: deliveries now carry `X-Vortex-Timestamp` and `X-Vortex-Signature-V2` (an HMAC over `<timestamp>.<body>`), so receivers can reject replayed deliveries. The existing body-only signature header is unchanged
