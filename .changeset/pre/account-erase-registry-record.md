---
"@tinychat/frontend": patch
---

With the account erase on, once the server reports the erase complete the owner has one more step, from the owner's tap: emptying the public location record, with the registry read back to confirm. The step can be retried or skipped. When it is skipped, fails with no retry to offer or cannot run (the phone app, a legacy record), the done state says the public record could not be emptied. A failed or pending erase never touches the record. An SDK without the clear operation has no step and the erase ends as it did.

Details: TC-4488
