---
"@tinychat/frontend": patch
---

Consolidate the Home finish-setup and repair-storage banners into a single mutually exclusive `RegistryStatusBanner` slot so at most one registry status banner can render at a time, with incomplete storage repair taking priority over finish-setup and staying coordinated with the shell finish-setup notice.
