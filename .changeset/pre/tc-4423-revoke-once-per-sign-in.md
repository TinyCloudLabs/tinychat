---
"@tinychat/frontend": patch
---

A kept TrustBot read grant whose revoke did not finish is tried once per sign-in. Ending a grant takes the owner's signature in the OpenKey window, so a window the owner dismissed, or a call that failed or hung, is not tried until the next sign-in, and no retry starts while another revoke awaits the owner. The status line tells the owner they will be asked on the next sign-in.

Details: TC-4423
