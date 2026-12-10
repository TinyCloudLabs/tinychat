---
"@tinychat/frontend": patch
---

The local-replication KV worker loads the page's hashed SDK WASM file instead of its own inlined copy (about 1.9 MB less JavaScript), and a Feed landing reads the share lists (shared with me, recording shares) and existing web connectors only after the Feed's first load. The recording-share stores' module now loads as its own chunk.
