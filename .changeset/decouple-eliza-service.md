---
"@tinychat/backend": patch
"@tinychat/frontend": patch
---

Decouple TinyChat backend, frontend, and Phala deployment workflows from `eliza-service`. Classic chat tool dispatch, meeting retrieval, and `/api/agent/session` now run strictly through the hosted MCP integration (and in-process Tavily `web_search`) without proxying to or requiring `eliza-service`, and the frontend stops polling `GET /api/agent/session` on non-classic-chat screens or after receiving `404`.
