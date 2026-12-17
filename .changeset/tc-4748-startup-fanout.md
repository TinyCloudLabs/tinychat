---
"@tinychat/frontend": patch
---

Reduce cold and warm startup node request fan-out by combining `getThread` into a single SQL query, deferring Chat mounting and background history prefetch until Chat opens, deduplicating `feed_agents` and `connector_state` startup reads, and syncing only active KV replica prefixes.
