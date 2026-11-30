---
"@omnidotdev/vortex-worker": patch
---

Workflow runs start again for workspaces whose plan limits the billing service sends as numbers. The monthly run cap read every limit as text and failed on a number, so each event-started run failed to dispatch and went to the dead-letter queue (this stopped Fractal's notification emails). Limits are now read as numbers, numeric text, booleans, or `unlimited`, and anything else still falls back to the plan's default rather than unlimited.
