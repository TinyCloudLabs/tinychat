---
"@tinychat/frontend": patch
---

After a page reload the session's wallet cannot sign, so stopping a share, ending a bot read grant, withdrawing the Fireflies import permissions and the permission withdrawal in account deletion failed without reaching the node. Each of those revokes asks the owner to approve that one revocation on OpenKey's sign screen, and a session whose wallet signs revokes as it did.

Details: TC-4623
