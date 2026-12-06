---
"@tinychat/backend": patch
---

Add an authenticated account erase, off unless ACCOUNT_ERASE_ENABLED is true, that removes every item the server holds for the signed-in address. It revokes the Google Calendar token first, refuses sessions issued up to the erase and refuses to renew a session whose grant was signed up to it, refuses a renewal lease that runs over 91 days, stops every call this backend signs to the bots service for the address until the erase is finished, stops transcript delivery and new transcript grants for the address until then, retries until a read-back of every key prefix is clean and keeps a content-free receipt for 12 months. An erase stays pending when a service that keeps data for the address is off in this process.

Details: TC-4416
