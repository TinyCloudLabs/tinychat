---
"@tinychat/frontend": patch
---

Use OpenKey match-only grants for opt-in peer speaker suggestions. Connect OpenKey under Peer Voiceprints in the current tab and invite enrolled peers. The first match downloads the verified TitaNet model (about 100 MB). Speaker audio stays on-device for matching; only a probe embedding and grant reference go to OpenKey. Ambiguous or unavailable matches fall back to calendar and transcript suggestions.
