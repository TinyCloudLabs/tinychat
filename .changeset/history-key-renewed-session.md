---
"@tinychat/backend": patch
---

The key for chat history can now last until the end the backend verified for a session restored through its renewal, instead of stopping at the first signed end. The end is read only from the bearer the backend itself issued, and only for the session key that signed the key.

Details: TC-4138
