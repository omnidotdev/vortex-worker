---
"@omnidotdev/vortex-worker": patch
---

The worker now warns at boot when `VORTEX_API_KEY` is not set, since without it the Fractal email workflow cannot check recipients against the Vortex email suppression list (it then sends with Herald's suppressions only). The key must equal vortex-api's `EMAIL_SUPPRESSION_LOOKUP_KEY` and authorizes that lookup and nothing else.
