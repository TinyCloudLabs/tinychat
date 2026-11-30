---
"@tinychat/frontend": patch
---

When a framed TinyCloud app requests additional permissions, open OpenKey directly instead of showing an intermediate in-app confirmation dialog. If the browser blocks the OpenKey popup, show a fallback notice with a "Continue in OpenKey" retry action.
