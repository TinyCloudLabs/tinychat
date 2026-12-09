---
"@tinychat/frontend": patch
---

TinyCloud One Feed: expired cards leave Needs you, Updates and Pending for History, marked Expired (TC-4645). An open
ask or task past its expiry (explicit or its urgency default) now counts as expired before the board marks it. An
expired card says "This card is now expired · <time>", never shows a future-tense "Expires", and hides its answer,
comment, snooze, drop, pin and done controls. A card open when it expires stays in place until folded. Answered,
closed, resolved and dropped cards keep their status after their original expiry passes. A held answer to an expired
card is not sent late.
