---
"@tinychat/frontend": patch
---

Home can show a card, off by default, that asks an account with older connector keys to move them onto their own encryption keys. The move uses the one-hour OpenKey approval that Connectors asks for, and nothing is moved when it is declined. Dismissing the card or declining the approval hides it for 7 days. Chat history is not part of this card.

Details: TC-4549
