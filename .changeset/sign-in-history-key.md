---
"@tinychat/frontend": patch
---

The sign-in asks for the one key Main's chat history is kept under, so reading that history needs no separate approval while the session lasts. The desktop app asks for it at every sign-in. On the web it is asked for once this browser has seen bot history turned on for the account. A web session without it signs in in OpenKey's own window to add it, and asks to set up encryption only when the account has none.

Details: TC-4322
