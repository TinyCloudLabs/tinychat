---
"@tinychat/backend": patch
"@tinychat/frontend": patch
---

Link previews and in-app HTML rendering stay fast on pages with very large numbers of unclosed or stray tags, comments, mailto links or style values, and the backend rejects oversized pages up front and falls back to a plain link when a page takes too long to process
