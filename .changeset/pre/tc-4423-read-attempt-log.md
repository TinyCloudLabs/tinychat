---
"@tinychat/backend": patch
---

Each TrustBot read attempt that settles ships one log line with its area, tool, outcome and the account pseudonym, and so does an attempt whose audit write fails and is refused. Every value comes from a closed list. The owner id, arguments, content and error text are never shipped.

Details: TC-4423
