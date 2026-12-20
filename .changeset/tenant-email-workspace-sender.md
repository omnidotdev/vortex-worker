---
"@omnidotdev/vortex-worker": patch
---

Email steps in workflows outside the Omni platform workspace now fail with a clear error instead of sending from Omni's own sender. They will send from the workspace's own verified Herald domain once that is available.
