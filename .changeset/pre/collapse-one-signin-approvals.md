---
"@tinychat/frontend": patch
---

Include Connectors' exact named keys, Bot History's single named key, default encryption network creation (`network.create`), and Conversation Canvas SQL in TinyCloud One's base sign-in manifest so web and desktop users approve them in one OpenKey step without whole-network decryption. Existing sessions restored from before this change continue to restore cleanly and fall back to on-demand prompts when a permission is missing, and Telegram read consent remains a separate opt-in.
