---
"@tinychat/backend": patch
---

Accept delegations for spaces hosted on another TinyCloud node when the owner's signed location record lists that node for the space, and read and write the space there. Delegations for the configured node work as before. The Courier node is now set with `COURIER_HOST` (default https://node.tinycloud.xyz) for both the backend and the bots gateway.
