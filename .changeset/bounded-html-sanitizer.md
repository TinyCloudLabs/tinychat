---
"@tinychat/backend": patch
"@tinychat/frontend": patch
---

Link previews and in-app HTML rendering stay fast on pages with very large numbers of unclosed or stray tags, and the backend rejects oversized pages up front
