---
"@tinychat/frontend": patch
---

A session restored through its renewal now signs the chat history key to the end of that renewal, kept within the end of the sign-in it is posted with, instead of failing once its first signed end has passed.

Details: TC-4138
