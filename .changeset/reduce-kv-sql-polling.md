---
"@tinychat/frontend": patch
"@tinychat/backend": patch
---

Reduce redundant KV polling across bots, Courier, adaptive onboarding, and TrustBot standing-read sweeps by gating frontend timers on page visibility, backing off onboarding probes, pausing background thread-list polling inside open threads, and caching settled owner sweep metadata between periodic full scans.
