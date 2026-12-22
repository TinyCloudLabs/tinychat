---
"@tinychat/backend": patch
---

Coalesce concurrent bot-history KV scans, add jittered exponential backoff to secret grant polling, and cache the transcriber index to cut idle backend and bot KV reads.
