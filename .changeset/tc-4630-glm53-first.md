---
"@tinychat/backend": patch
"@tinychat/frontend": patch
---

New chats choose z-ai/glm-5.3 first when RedPill reports it healthy, then kimi-k3, glm-5.2 and qwen. Existing chats keep their model and the picker order is the same.

Details: TC-4630
