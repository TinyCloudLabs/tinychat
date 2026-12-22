---
"exo-desktop": minor
"@tinychat/frontend": minor
---

The Mac app now updates itself in-app (TC-4275): it checks for signed stable releases at launch and every 4 hours, downloads updates in the background, and lets you click **Update** or **Restart to update** directly from the `Update available` footer line, Check for Updates dialog, Settings, or toast with live download progress. It never restarts on its own and waits until any recording finishes before restarting. Existing installs need one manual update to this release; after that, signed stable updates install in-app.
