---
"exo-desktop": patch
---

Fix the OpenKey sign-in modal rendering unstyled in the desktop app by disabling Tauri's automatic `style-src` CSP nonce injection while keeping `script-src` hashing enabled.
