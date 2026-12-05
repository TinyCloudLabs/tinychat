---
"@tinychat/frontend": patch
---

Delete OpenKey account asks for a confirmation, revokes the Fireflies import permissions and has the server erase the account's data. When the server reports the erase complete, the card says so and offers Continue to OpenKey. A new account sees why its Home waits while the old erase runs, and a refused session says so on the sign-in screen.

Details: TC-4416
