---
"@tinychat/frontend": minor
"@tinychat/backend": patch
---

Speed up TinyCloud One startup, Feed caching, and TrustBot reads:

- Overlap `AppRoot` download and IndexedDB prefetch with the first paint frame, skip the Ed25519 polyfill when native WebCrypto Ed25519 works, preconnect `https://openkey.so`, and split non-Feed static imports (voice note consent constant, legacy-origin migration checks, shared-thread surface, background drain record store, connector sync components, voiceprint matcher, and adaptive Feed sheets/utilities) out of the initial `AppRoot` chunk.
- Persist append-only Feed delta cursors and fingerprints in `localCache` so unchanged warm reloads transfer zero card/response rows, skip redundant Zod parsing and IndexedDB re-writes, and hydrate automatically when new rows, registry/setting changes, or rollbacks occur.
- Replace the full-table `listFeedCards` approval re-issuance check with a single-row `WHERE card_id = ? ORDER BY sequence DESC LIMIT 1` SQL query.
- Extract pure finite state machine for the Feed live-update stream lifecycle (`feedStreamMachine.ts`, wired into `feedStore.ts`).
- Defer non-critical Feed chunk preloads until idle after first paint and reuse memoized `timingOf(entry)` in the clock-boundary effect.
- Parallelize `grants.status`, `telegramGrants.status`, and `grants.renewalStatus` in `backend/src/routes/trustbot-reads.ts`.
