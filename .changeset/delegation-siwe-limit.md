---
"@tinychat/backend": patch
---

The transcript delegation route accepts a sign-in message of up to 32 KiB, up from 16 KiB. The message is verified ahead of any use or storage and the route is authenticated and limited to six requests an hour per address.
