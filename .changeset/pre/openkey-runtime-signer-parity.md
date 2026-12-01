---
"@tinychat/frontend": patch
---

Restore OpenKey runtime signer parity so OpenKey always handles runtime permission approval prompts across all OpenKey key types (`MANAGED`, `EXTERNAL`, and omitted `keyType`) without showing an extra SDK permission dialog beforehand, and tag `OpenKeyEIP1193Provider` with `isOpenKey = true`.
