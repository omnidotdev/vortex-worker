---
"@omnidotdev/vortex-worker": patch
---

Run history no longer stores credentials. A failed run or step stores its error with Authorization values, auth tokens, and any value of a worker secret redacted, and step results redact a worker secret even under a plain input name. A step of an unknown type now fails with `Unknown step type "<type>" in step "<id>"` instead of an error that repeated the whole step.
