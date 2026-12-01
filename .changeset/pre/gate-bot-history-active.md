---
"@tinychat/frontend": patch
---

Gate bot chat history loading and OpenKey authorization in `BotView` on `active` so hidden chat panes mounted behind Feed do not trigger history permission prompts until a bot is opened.
