---
"@tinychat/frontend": patch
---

The Feed opens and updates much faster with many cards: a typed card's payload is checked once instead of once per card per render, and plain cards no longer trigger that check for the whole feed. At 120 cards the longest freeze drops from about 1.9 s to about 0.14 s.
