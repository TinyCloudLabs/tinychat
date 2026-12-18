---
"@tinychat/frontend": patch
"@tinychat/backend": patch
---

Update the pinned TinyCloud and OpenKey SDKs, and open connector keys without a separate vault unlock:

- `@openkey/sdk`: 0.13.0-beta.5 -> 0.13.0-beta.10
- `@tinycloud/node-sdk`: 3.23.0 -> 3.32.0
- `@tinycloud/node-sdk-wasm`: 1.8.0 -> 2.0.0
- `@tinycloud/replica`: 0.4.14 -> 0.6.1
- `@tinycloud/sdk-core`: 3.23.0 -> 3.32.0
- `@tinycloud/sdk-services`: 3.23.0 -> 3.32.0
- `@tinycloud/web-sdk`: 3.23.0 -> 3.32.0
- `@tinycloud/web-sdk-wasm`: 1.8.0 -> 2.0.1

The vault is ready as soon as you sign in, so connector keys are available once the session holds their grant. Asking for that grant is the only step left.
