---
"@tinychat/frontend": patch
---

Lazy-load Settings, Share, and secondary dialog modules off initial Feed boot, defer background chat model enrichment until Feed is fresh, and deduplicate boot `/api/storage/status` and `/api/profile` reads.
