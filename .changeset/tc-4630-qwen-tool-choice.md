---
"@tinychat/backend": patch
---

Meeting questions on Qwen 3.6 failed in about 170 ms with a 400 from the model service, and on Kimi K3 and GLM 5.2 they ran to the 60 s interpretation limit. The interpretation request sends `tool_choice: "auto"` for these three models, and the plan check with its one correction round applies as for other models.
