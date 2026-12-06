---
"@tinychat/frontend": patch
---

A Feed sync that changes nothing no longer re-renders the Feed, and one that changes a card keeps every other card as it was, so their cached checks still hold. A typed card with no valid record, or an earlier revision in History, no longer rebuilds every other agent's typed context.
