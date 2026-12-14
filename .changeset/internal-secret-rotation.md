---
"@omnidotdev/vortex-worker": patch
---

`INTERNAL_API_SECRET` can be rotated without refused event pushes: set the optional `INTERNAL_API_SECRET_PREVIOUS` to the value being retired and the worker accepts both until you unset it.
