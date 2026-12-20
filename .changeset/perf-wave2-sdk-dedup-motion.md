---
"@tinychat/frontend": minor
---

Trim `AppRoot` startup bundle size by removing duplicate SDK barrel imports and eager animation runtime code:

- Replace `motion/react` usage in `PrivateCloudCharacter` with pure CSS keyframes and a lightweight `prefers-reduced-motion` hook, removing the eager `motion-dom` animation runtime from the initial `AppRoot` chunk.
- Reuse `@tinycloud/web-sdk` re-exports in `webSignInPrefetch.ts`, `botHistoryKey.ts`, and via a scoped Vite build alias for `packages/client/dist/manifest.js`, inline two constant strings (`REGISTRY_SETUP_URL` and `BOT_HISTORY_KEY_PATH`), and dynamically load `renewalReceipt.ts`, `legacyKeyReseal.ts`, `@tinycloud/sdk-core` lookup helpers, and renewal proof helpers on demand.
- Split `registerPendingVoiceNotesRecovery` / `schedulePendingVoiceNotesRecovery` into `pendingVoiceNotesRecovery.ts` so `openkeyNativeRenewal.ts` no longer pulls `PendingVoiceNotesSaver.tsx` into `AppRoot`.
