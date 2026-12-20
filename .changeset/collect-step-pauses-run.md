---
"@omnidotdev/vortex-worker": patch
---

A collect step now pauses its run until its events arrive or it times out, then continues from the next step, and a collect inside a loop or other block fails instead of skipping the wait.
