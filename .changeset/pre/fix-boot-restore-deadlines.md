---
"@tinychat/frontend": patch
---

Add boot deadlines around web session restore, local-copy Web Lock cleanup, replica startup, and capture handoff so a stalled lock, chunk, or IndexedDB read no longer leaves TinyCloud One stuck on "Restoring your session…".
