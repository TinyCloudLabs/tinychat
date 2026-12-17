---
"@tinychat/frontend": patch
---

Verify that a newer build is actually live before showing the "New version of TinyCloud One available" reload banner, automatically hide stale update prompts when the page already runs the latest build, and make Reload recover cleanly if a waiting service worker already activated.
