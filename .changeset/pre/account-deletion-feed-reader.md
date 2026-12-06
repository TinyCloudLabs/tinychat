---
"@tinychat/backend": patch
---

The backend can read the OpenKey account-deletion feed and erase what it holds for a deleted account 24 hours after the deletion. It ships off: with no settings it builds nothing, and once configured it only records what it would erase until the real erase is switched on. A circuit breaker holds every erase when a batch looks wrong, and an operator can cancel one event.
