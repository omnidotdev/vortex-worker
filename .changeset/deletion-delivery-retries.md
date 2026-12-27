---
"@omnidotdev/vortex-worker": patch
---

Account and workspace deletion events can now be retried for about a day, so a receiver that is down for hours still gets them. When one is finally given up on, operators get at most one email an hour, with no account or workspace details.
