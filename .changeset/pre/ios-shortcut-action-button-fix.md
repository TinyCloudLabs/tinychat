---
"@tinychat/frontend": patch
---

Fix iOS Record a Voice Note shortcut failing from the Action Button with an unknown error by broadening background-to-foreground retry, guarding optional audio session hints, ensuring Live Activity setup, and surfacing readable shortcut errors.
