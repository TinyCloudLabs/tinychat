---
"@tinychat/frontend": patch
---

When reopening a private chat, let the SDK finish restoring saved permissions before asking OpenKey. Expired or missing permissions still require approval.
