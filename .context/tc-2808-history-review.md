# TC-2808 / tinychat #660 review brief

Head: 69c6897921805712ac473b2007e4bef524b3c42c. Security-reviewed product head: aae497f6b30f7ba9a52347ee47c58d37a3acfc52. Draft PR: https://github.com/TinyCloudLabs/tinychat/pull/660 . One commit on 1e59c3cf. No merge or deploy authority. Bots stay dark. Standing order: never SSH to or open port 10022 on any Phala CVM without Naomi's explicit word.

F1: `frontend/src/bots/historyAuthorization.ts` gates on `/api/bots/status enabled:true`, reconnects the authenticated owner on the page, and requests only network.create/decrypt on that owner's exact default network. The SDK clamps the requested runtime-grant expiry to the live session. Only foreground send/history-read paths call it; background renewal only narrows the existing KV grant. Normal sign-in manifests are unchanged. Decline leaves the network/journal alone. Backend delegation remains get+put only on the hashed-owner history prefix. Unit tests cover gating, scope, session lifetime and decline. Real-node test uses `webSignInManifest(WEB_APP_MANIFEST, [], address)`, with the same disabled account bootstrap as createTinyCloudWeb, and proves initially absent decrypt authority, owner-approved setup, encrypted archival, backend decrypt refusal, real create-only 412, and owner decryption after session/grant rotation. Missing network retains the pending challenge and creates no expiry notice.

F2: `bots/src/aci.ts` passes a request AbortController into ACI fetch. Cap overflow/audit failure aborts before reader cleanup. Regression uses installed aci-verifier's actual connectAciWithTransport/clone/hash implementation with a fixture identity and bounded source. It observes request abort, responseError and <=8 MiB +128 KiB source consumption while releasing no model bytes. This tests transport cancellation, not hardware attestation.

F3: the public acknowledgment route captures backend receive time and forwards only id+receivedAt. It ignores client renderedAt and rejects deleteAt. The supervisor computes/persists the deadline from that trusted receive time; the UI updates to the returned persisted deadline. Semantics are client-reported render, not proof of rendering. A future-client-time route test cannot extend the deadline. Existing expiry/no-ack/reconnect tests remain green.

F4: bots package override selects @phala/dcap-qvl 0.7.0, allowed by aci-verifier 0.11.0's ^0.7.0 range. Standalone frozen lockfile is updated. Local offline verification with the installed package accepts OpenCredentials' valid issuer-entry TDX fixture at its recorded verification time and rejects a tampered quote. No live Phala runtime exercised.

Local evidence under /var/tmp/tc2808-review.2PhBqf: backend3354 pass/14skip; bots125 pass; focused frontend23 pass; browser notice6 assertions; real-node32 assertions; TypeScript bots/backend/frontend and changed-file ESLint pass. New upstream-abort/server-ack-time/bots-gate mutants killed (scripts restore in finally). Existing main test files untouched. Monica exact-head copy PASS; SDK modal wording/X-padding follow-up owned separately.

Real-node command (reviewer supplies its own private loopback node):
HOME=<private-home> TC_HOME=<private-tc> BOT_HISTORY_TEST_NODE=http://127.0.0.1:<port> bun test backend/src/__tests__/bot-history-network.test.ts

Browser command:
HOME=<private-home> TC_HOME=<private-tc> BOT_HISTORY_BROWSER=/home/tinycloud/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome bun test test/bot-history-notice.e2e.test.ts

Scratch state and HOME/TC_HOME moved to private /var/tmp (mktemp directory); owned node PID stopped after tests. Private fixture verifier script and output: /var/tmp/tc2808-review.2PhBqf/verify-dcap.ts and dcap.log. Consent capture: .context/tc-2808-history-consent-390.png . Prior expiry capture: .context/tc-2808-history-expiry-390.png . CI/re-review pending when this brief was written; query exact head before using it as approval evidence.

Naomi authorized a separate +14/-0 allowlist-only commit for the two history fixture screens, using the identical existing empty-feed scope/reason. Focused phone and phone-land light/dark captures pass (8 captures, 6 tests). Private P3 TC-2856 (owner:naomi, related TC-2808) records the on/after 11-17 dependency re-check. Bobbie PASS WITH CONDITIONS on product; C1 is a pre-enable canary click-through after deploy, explicitly not a merge gate per Naomi. Bobbie verified the final allowlist delta and carried PASS WITH CONDITIONS to 69c68979. All CI at final head remains required.

Final verification: all exact-head CI green at 69c6897921805712ac473b2007e4bef524b3c42c, including native build and ad-hoc signing dry run; release signing preflight intentionally skipped. Exact head sent to Naomi and Bobbie. No merge/deploy performed.
