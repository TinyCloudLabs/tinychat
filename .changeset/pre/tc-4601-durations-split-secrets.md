---
"@tinychat/frontend": minor
"@tinychat/backend": minor
---

Durations and split-secrets policy (`TC-4601`).

- Web and desktop sign-in no longer asks for connector secrets (Fireflies, Granola, Google Meet) or the Bot History key decrypt. It is signed for 30 days with renewal on by default. Connector keys, the calendar link and Bot History decrypt are asked for when they are used, for one hour by default. Background sync waits as locked instead of prompting.
- Notetaker and Calendar transcript delivery, the backend delegation, the hosted MCP consent and Feed (sitrep) grants now last up to 90 days. Notetaker keeps renewing from the renewed sign-in. The backend's session, bearer, erase and tombstone ceilings move with them.
- iOS and Android sign-in uses `@openkey/sdk-capacitor` 0.2.0-beta.2 and asks for standing 90-day renewal. A leased grant is admitted by the node at sign-in, restored through its lease, and its backend session is reissued at `/api/auth/verify-renewal`. A grant without a lease keeps OpenKey refresh. The Android WebView redirect patch now also covers the step-up redirect.
- TrustBot standing reads renew 30 days at a time. Telegram read grants, Bot History grants and keys, and Courier peers last up to 30 days. Secret asks suggest one hour, and Main can ask for up to 7 days.
- The retrieval skill pack 0.1.1-onboarding.31 sets up its grant for 90 days.
