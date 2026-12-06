---
"@tinychat/frontend": patch
---

Harden Android data-at-rest (TC-4554): exclude `app_webview/`, `files/voice-notes/`, and `files/models/` from Android backup and device-transfer rules, and move the Android backend session bearer token into Android Keystore (`noBackupFilesDir`) with one-time verified migration from `localStorage`.
