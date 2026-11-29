---
"@tinychat/frontend": patch
---

When turning a TrustBot read area off cannot confirm the revoke of its grant at the node, the app keeps the grant id on the device, retries the revoke on each renewal tick until the node confirms it or the grant ends, and shows the owner a message with the date the grant ends by itself. The setting is turned off in every case.

Details: TC-4423
