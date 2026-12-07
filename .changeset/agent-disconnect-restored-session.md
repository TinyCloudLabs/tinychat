---
"@tinychat/frontend": patch
"@tinychat/backend": patch
---

Disconnect agent in Settings revokes the agent's access when the page has been reloaded by asking the owner's OpenKey to sign each revocation, and the backend stops listing each grant once it is revoked.
