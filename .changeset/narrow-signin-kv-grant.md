---
"@tinychat/frontend": patch
"@tinychat/backend": patch
---

Sign-in asks for One's own folders in the applications space and the voice-note job folder One uses, not for read, write and delete on every app folder there. The hosted voice-note job claim is stored under that folder in One's own path. The Ledger tile is hidden for new sign-ins; the app opens by its URL and asks for its own read then. Drive's all-apps read asks when it is first needed. Sessions signed on the earlier grant keep it until the next sign-in, and nobody is asked to sign in for this change.

Details: TC-2043
