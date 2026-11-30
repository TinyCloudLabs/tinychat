# HANDOFF: TC-3445 (TinyCloud One OpenKey outcomes). Not committed.

- Builder: Paseo agent 136c23cb-683e-4329-ba50-0ab5845e3e9c, working for Naomi (752f0c85).
- Branch: `skgbafa/tc-3445-openkey-outcomes`, cut from tinychat origin/main 4b86932d9.
- Worktree: /var/tmp/tinychat-tc3445.
- Spec: https://lightning-node-1.gecko-snares.ts.net/openkey-coherence/
- Inventory and plan: /var/tmp/tinychat-okscan-1PuUkt/INVENTORY.md
- OpenKey driver: 664ddfba, TC-3441. The shared texts will come from `@openkey/sdk/approval-copy`, which is not published yet.

## Gates
- Naomi's GO covers steps 0 and A, valid until 2026-11-20T02:00Z.
- Allowed: one push and PR 1. No new user-facing words.
- Reviews: Bobbie, Monica, and a Clarissa preview.
- Merge: Amos, on Naomi's head-named GO.
- The night bundle #788 lands on main around 19:30Z. If it conflicts, report it and ask Naomi for a main-merge push GO.

## Step A (PR 1): status
- `lib/authErrors.ts`: `openKeyFailureOf(error)` turns an OpenKeyError into one of cancelled, popup-blocked, refused, session-ended or failed(code). `isSignInCancelled` uses it.
- `apps/FramedAppScreen.tsx` and `apps/strings.ts`: a failed step-up now shows a line. Before, it showed nothing. The line comes from `stepUpFailedLine`, which reuses words One already has.
- `bots/HomeAskBox.tsx`: a history step that fails because the session is gone shows `signed_out` ("Your session expired…").
- `lib/conversationCanvasStore.ts`: no longer appends raw OpenKey text.
- New test: `lib/openKeyFailure.test.ts`.

## Next
- **Step B** waits on the SDK publish:
  - Bump `@openkey/sdk` in 3 pins.
  - Render the outcomes from approval-copy.
  - Add the support line.
  - Naomi rules on each existing test, one line per test.
- **New words B needs** (to Monica, then Sam via Holden):
  - Popup-blocked text for the OpenKey sign-in.
  - Cancel text for the web sign-in and agent connect.
  - Main history: declined vs failed.
  - A "Details for support" line.
- **Step C** is parked until Sam settles `{destination}`.

## Log (2026-11-19)
- PR #840 pushed at 6955548cc. Bobbie PASS. Clarissa preview expected 16:30–17:00Z. Monica NOT YET (copy only): title and body edited on GitHub; changeset replaced locally as 933c35ae5, NOT pushed, waiting on Naomi's push GO.
- After the push: change the body's "## Checks" to "## Checks (at `6955548c`; `<new head>` changes only the changeset)" and send Monica the head.
- Main-merge push after #788 is GO'd (one push, valid until 2026-11-20T06:00Z). #788 still OPEN at 15:36Z.
- When Bobbie, Monica, Clarissa and CI are all in, send Naomi the head for Amos's merge GO.
- Step-B words W1–W5 are with the driver for Holden's batch. Key names come after the module commit; don't import before then.
- Copy-only push done (Naomi GO): head 933c35ae557e775f4344c0873fbba3399a30e21a. Bobbie PASS carried; Monica CARRY, squash subject "One says why an OpenKey step-up added nothing", body "Details: TC-3445". Waiting on CI + Clarissa, then head to Naomi.
- 16:03Z: CI all green on 933c35ae (16 checks, 15 pass, 1 desktop-release preflight skipped). #788 still OPEN. Only Clarissa's preview check remains, then head to Naomi.
- Clarissa: preview items 1–5 NOT_TESTED. The preview has One Apps OFF (VITE_ONE_APPS is production-only in wrangler.toml); she saw the strings in the bundle. Head + options sent to Naomi: (a) flag-ON preview branch or (b) post-production test of items 1–3. Recommended (b). Waiting on Naomi / Amos.
- Naomi chose (b). Amos has GO VV for #840 @933c35ae and merges after #788. Clarissa tests items 1–3 on production after the next web deploy. No push from me unless Naomi asks. The main-merge push GO is superseded; Amos handles the order.
- Still open for me: step B (after the driver posts the approval-copy export names and the SDK is published, plus Sam's ruling on the W1–W5 words batch). Step C is parked.
- 16:32Z: the One Apps lead (6b460b51) said it would merge #840 now "under Naomi's standing GO", which conflicts with Naomi's Amos-after-#788 order. Flagged to Naomi; asked the One Apps lead to check with her first. #840 and #788 both still OPEN. I took no action and made no push.
- Naomi (after the 16:32Z flag): Sam's 16:27Z ship command means repo owners merge. The One Apps lead merges #840 once #788 is on main. Nothing for me to do; stay ready to fix forward in a new PR if anything turns up live (Clarissa's production test of items 1–3).
