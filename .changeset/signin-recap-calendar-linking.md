---
"@tinychat/frontend": patch
---

The web sign-in grant leaves out Calendar linking's two entries, a secrets entry and its encryption key, which brought the signed sign-in message past the backend's size limit for the transcript delegation. Calendar linking asks for them in an OpenKey approval when a user links a calendar, unlinks it or links existing notes, with the same description text. Reads in the background never prompt. A test builds the sign-in message with the SDK and keeps it at the size of the 0.23.12 sign-in.
