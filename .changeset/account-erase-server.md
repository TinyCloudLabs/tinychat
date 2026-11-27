---
"@tinychat/backend": patch
---

Add an authenticated account erase that removes every item the server holds for the signed-in address. It revokes the Google Calendar token first, refuses sessions issued up to the erase, retries until a read-back of every key prefix is clean and keeps a content-free receipt for 12 months.

Details: TC-4416
