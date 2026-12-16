---
"@omnidotdev/vortex-worker": minor
---

HTML email steps now escape every template value they insert into the body, so data from an event shows as text instead of being read as HTML; a step whose body is complete HTML it built itself opts out with `trustedHtml: true`. Email subjects are kept to one line, and an address containing a line break is refused.
