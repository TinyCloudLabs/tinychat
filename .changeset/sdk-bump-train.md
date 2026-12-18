---
"@tinychat/frontend": patch
"@tinychat/backend": patch
---

Bump pinned TinyCloud and OpenKey SDK dependencies:

- `@openkey/sdk`: 0.13.0-beta.5 -> 0.13.0-beta.10
- `@tinycloud/node-sdk`: 3.23.0 -> 3.31.1
- `@tinycloud/replica`: 0.4.14 -> 0.6.0
- `@tinycloud/sdk-core`: 3.23.0 -> 3.31.1
- `@tinycloud/sdk-services`: 3.23.0 -> 3.31.0
- `@tinycloud/web-sdk`: 3.23.0 -> 3.31.1

Connector secrets follow the 3.31 secrets API: the vault has no separate unlock step, so a signed-in session reads and writes connector keys once it holds their grant.
