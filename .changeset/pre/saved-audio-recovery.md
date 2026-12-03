---
"@tinychat/frontend": patch
"@tinychat/backend": patch
---

Recover saved voice notes that never finished transcribing. On open, each overdue note with verified stored audio gets one automatic attempt, up to 5 per open, and a note that cannot be recovered shows Not transcribed with a retry button. Stored-audio uploads from the browser get a timeout sized to the file. Add an authenticated private job lookup by idempotency key.
