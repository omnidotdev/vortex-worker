---
"@omnidotdev/vortex-worker": minor
---

Honor subscription conditions on delivery

A subscription's optional CEL `condition` is evaluated against each matching event, and the event is delivered only when it is true. A condition that does not parse or evaluate matches nothing. Requires the vortex-api migration that adds the `condition` column, so deploy vortex-api first.
