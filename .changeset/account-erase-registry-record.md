---
"@tinychat/frontend": patch
---

With the account erase on, the erase empties the owner's public location record first, in the owner's own session, and reads the registry back to confirm. When it cannot be emptied the owner can retry or erase anyway. When no retry can help, or the owner erases anyway, the done state says the public record could not be emptied. An SDK without the clear operation leaves the erase as it was.

Details: TC-4488
