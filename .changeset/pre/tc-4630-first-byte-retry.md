---
"@tinychat/backend": patch
---

A meeting request whose first model call returns no response byte within 15 seconds is cut off and sent a second time to the same model. A call that has started to answer, or that fails with an error, is not re-sent.

Details: TC-4630
