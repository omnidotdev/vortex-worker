---
"@omnidotdev/vortex-worker": patch
---

A collect step in a run with no workspace, or with a correlation value that is not valid text, now fails instead of waiting forever, and such a value in an incoming event no longer stops the event from completing other collect steps.
