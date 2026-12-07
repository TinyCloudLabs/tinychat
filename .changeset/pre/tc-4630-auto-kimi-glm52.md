---
"@tinychat/backend": patch
---

Meeting questions on Kimi K3 and GLM 5.2 ran to the 60 s interpretation limit. The interpretation request sends `tool_choice: "auto"` for these two models, as it does for Qwen 3.6, and the plan check with its one correction round applies as for other models.

Details: TC-4630
