---
"@tinychat/frontend": patch
"exo-desktop": patch
---

External links and unframed apps in the Mac desktop app now open directly in your default browser on both plain click and Cmd-click, including billing links, Feed links, and One Apps tiles. On the web, passkey and account links open in a browser tab rather than the Feed link sheet, and subdomain framing checks cover Tailscale (`ts.net`) and common workspace hosts.

Embedded One Apps screens now show a non-blocking loading state while an app starts, an offline notice when your connection drops, and an option to open the app in its own tab if loading takes longer than eight seconds.

Desktop update checks now read the repository's recent releases list rather than `/releases/latest`, so stable update checks still find the highest SemVer `exo-desktop@...` release when backend or frontend tags were published more recently.
