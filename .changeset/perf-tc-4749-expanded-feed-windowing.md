---
"@tinychat/frontend": patch
---

Window live Expanded Feed sections to an initial viewport slice with progressive scroll loading, bypass per-card Motion layout projection in Expanded view, and replace quadratic per-render loops in `humanFeedReference` and `projectSitrepCard` with linear pre-indexed lookups (TC-4749).
