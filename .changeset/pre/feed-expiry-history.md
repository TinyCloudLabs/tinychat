---
"@tinychat/frontend": patch
---

TinyCloud One Feed: expired cards leave Needs you, Updates and Pending for History, marked Expired (TC-4645). An open
ask or task past its expiry (explicit or its urgency default) now counts as expired before the board marks it. An
expired card says "This card is now expired · <time>" and never shows a future-tense "Expires". Answered, closed,
resolved and dropped cards keep their status after their original expiry passes. A late answer can still be sent: an
expired question keeps its options, its own answer and its comment box, an expired task can still be marked done, and
the card says its agent may no longer be waiting for it. After a late answer the card stays in History and says its
agent may not act on it until the agent takes it up. Snooze, drop, pin, "Fine, go ahead" and the `a` shortcut stay off
on an expired card, and an expired approval still takes no code.
