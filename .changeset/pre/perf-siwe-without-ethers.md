---
"@tinychat/frontend": patch
---

Keep ethers v6 out of the AppRoot chunk: siwe 3's `ethers` import (used only by `verify()`, which the web app never calls) resolves to a stub whose functions throw, cutting about 547 KB raw (176 KB gzip) from first-load JavaScript.
