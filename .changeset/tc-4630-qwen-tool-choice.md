---
"@tinychat/backend": patch
---

Qwen 3.6 meeting questions failed in about 170 ms with a 400 from the model service. The interpretation request sends `tool_choice: "auto"` for this model, and the plan check with its one correction round applies as for other models.
