---
"@omnidotdev/vortex-worker": minor
---

Deliver to encrypted subscription target URLs

vortex-api now stores subscription target URLs encrypted, since a URL can carry a webhook credential. The worker decrypts the target with `ENCRYPTION_KEY` (the same key as vortex-api) right before each delivery attempt, and never logs or stores it. Targets stored before encryption keep delivering. A target that cannot be decrypted fails the attempt with error class `target` and is retried, so fixing the key lets it finish; the worker warns at boot when `ENCRYPTION_KEY` is unset.
