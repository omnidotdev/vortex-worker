---
"@omnidotdev/vortex-worker": minor
---

Email steps accept a `fallbackFrom` sender. When Herald refuses the step's sender address, for example because its domain is not verified yet, the email is sent once more from the fallback sender instead of failing.
