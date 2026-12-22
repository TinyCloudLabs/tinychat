# TinyCloud One

Reusable TinyCloud app substrate with OpenKey browser identity, backend SIWE
session verification, manifest-backed backend delegation, stale-policy
invalidation, and one delegated KV probe.

This app was generated with:

- App id: `xyz.tinycloud.tinychat`
- App name: `TinyCloud One`
- Backend operational prefix: `ops.tinychat.backend`
- Frontend package: `@tinychat/frontend`
- Backend package: `@tinychat/backend`

## UI Style

TinyCloud One's look comes from tokens, not per-component values. The palette (TinyCloud One's
neutral zinc greys, light and dark, following the system theme), the type roles (Literata for
display titles only, the system sans for everything else), radius, shadow and
motion are defined in `frontend/src/index.css` and `frontend/tailwind.config.js`.
`frontend/src/designTokens.test.ts` checks the palette's contrast pairs. To see
the tokens and primitives rendered, run the screenshot harness
(`bun run --cwd test exo-ui:screens`) and open the primitives gallery in its
contact sheet.

## Native CI routing

`mobile.yml`, `desktop.yml`, `transcript-eval.yml` and `frontend.yml` always report
their aggregate checks: **Mobile checks**, **Desktop checks**, **Metal checks** and
**WebKit checks**. A skipped native job is accepted only on a pull request or
merge-queue entry whose input detector succeeded and found no matching paths. Failed, cancelled or
unexpectedly skipped builds fail the aggregate check; existing job names remain
unchanged.

`.github/workflows/native-changes.yml` compares the whole PR with its merge base
(a merge-queue entry with the queue's base commit),
including deleted files and both sides of renames. Native inputs include all of
`mobile/`, `desktop/`, `ios/`, `android/`, `frontend/`, `packages/`, `patches/`,
`scripts/`, `test/`, `.github/`, `agent-skills/` and `agent-setup/`. Every root-level
file and every nested workspace manifest, lockfile and install configuration is
included, even outside the frontend (for example `backend/package.json`).
This deliberately runs the broad native checks for root README-only edits too.
Metal instead selects `desktop/`, Cargo/toolchain inputs, Bun configuration, its
workflow/detector, and the two web files embedded by Rust (`frontend/.env.production`
and `frontend/src/capture/recorder/recordShortcut.ts`). It skips JS package and browser-test edits.
WebKit selects `frontend/`, `test/`, `packages/`, `patches/`, workspace install/build
configuration and its workflow/detector: it tests screen overflow as well as the halo.
Swift/Rust-only, backend-source-only and documentation-only PRs skip WebKit.
Run the real-git input fixtures with
`python3 .github/scripts/test-native-changes.py`; PR input jobs run them too.

Merge-queue entries select macOS work with the same rules, so an entry with no
native input leaves the shared macOS runners to releases; the full frontend suite
still runs there because it is a required check. All macOS checks run without path
selection on every push to `main` or `release/**`, and the repository's `exo-desktop@*`,
`@tinychat/frontend@*` and `@tinychat/backend@*` release tags. Signing and release
publication remain in their existing workflows. These four CI workflows cancel
superseded PR runs and superseded pushes to `main`, grouped by workflow and PR/ref.
Manual, scheduled, tag, release-branch and merge-queue runs stay independent and
are not cancelled. The latest main push still runs the full checks.

## Local TLS

OpenKey/passkey checks may use HTTP localhost when the identity flow supports
it; otherwise use trusted HTTPS. If the browser shows a TLS certificate warning,
WebAuthn can fail even after clicking through the interstitial. Do not debug
auth or delegation flows on a warning page.

Searchable error:
`WebAuthn is not supported on sites with TLS certificate errors`.

If `frontend/localhost.pem` and `frontend/localhost-key.pem` exist, both dev
servers use the trusted local certificate:

- frontend: `https://localhost:5186`
- backend: `https://localhost:3014`

Without those files, both servers fall back to HTTP.

Generate local certs with:

```bash
mkcert -install
mkcert -key-file frontend/localhost-key.pem -cert-file frontend/localhost.pem localhost 127.0.0.1 ::1
```

## Run

Create a backend env file:

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

Then set `BACKEND_PRIVATE_KEY` in `backend/.env` or your shell and run from the
repo root:

```bash
bun run dev
```

Default local URLs:

- frontend: `http://localhost:5186`
- backend: `http://localhost:3014`

When trusted local certs exist, both switch to HTTPS on the same ports. Leave
`frontend/.env` without `VITE_BACKEND_URL` unless you need an explicit backend
override; the frontend derives `http` or `https` from the page protocol.

Web sign-in starts an unbound SIWE nonce request and manifest load while the
OpenKey connection is in progress. The nonce is scoped to that sign-in attempt:
if it is four minutes old when signing begins, the app requests a new
address-bound nonce; it refuses to sign if SDK setup lets the nonce age out.
After backend verification succeeds, the SDK-retained provider can sign later
user-approved operations; abandoned sign-in attempts remain blocked.
The backend must enforce the signed SIWE domain and URI (TC-1201) before
previewing this flow. Native sign-in is unchanged.

## Verification

Use build and root tests as unauthenticated smoke checks:

```bash
bun run build
bun run test
```

Those checks do not exercise OpenKey, WebAuthn, TinyCloud space setup, or the
browser delegation grant. For runtime verification, start the app and run the
interactive real-auth check from another terminal:

```bash
bun run test:real-auth
```

Playwright opens a headed browser, a human completes the real
OpenKey/WebAuthn/TinyCloud space and backend delegation flow, and then
Playwright keeps using that same live browser session to update and verify
the probe. This is not an auth bypass.

The command launches installed Chrome when available so platform passkeys
behave like a normal browser. If it asks for an external security key or
says to insert a key, rerun with:

```bash
REAL_AUTH_BROWSER=chrome REAL_AUTH_USER_DATA_DIR=.auth/chrome-profile bun run test:real-auth
```

When using trusted mkcert HTTPS, Bun's backend polling may also need the
mkcert root CA. The real-auth command auto-detects local mkcert certs when
possible; it only auto-switches to HTTPS when the mkcert root CA is
available. If your shell cannot find `mkcert`, run with the CA path explicitly:

```bash
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" FRONTEND_URL=https://localhost:5186 BACKEND_URL=https://localhost:3014 REAL_AUTH_BROWSER=chrome REAL_AUTH_USER_DATA_DIR=.auth/chrome-profile bun run test:real-auth
```

Use HTTP localhost or trusted HTTPS. Stop and fix the local certificate setup
if the browser shows a TLS warning page; WebAuthn is not supported on sites
with TLS certificate errors. Do not commit `.auth/`, browser traces,
screenshots, videos, or reports from real-auth runs.

## Voice-note backfill dry run

Run `node scripts/voice-note-backfill-dry-run.mjs --help` for the read-only CLI
options. Defaults are 7,200 seconds and 120,960,000 bytes; no apply mode exists.

The planner assumes PTX accepts these six audio MIME types raw: `audio/mpeg`,
`audio/wav`, `audio/ogg`, `audio/mp4`, `audio/webm`, and `audio/flac`. It does
not query PTX's runtime `content_types`. If PTX advertises fewer types, the app
may decode a type the planner estimates as raw into 16 kHz mono WAV. The
planner's estimate can then understate the upload size (32,000 bytes/second ×
duration + 44 bytes) and miss the PTX byte cap.

## Releases

For a PR handoff, follow [From PR to verified deployment](docs/deployment.md#from-pr-to-verified-deployment).
Run `node scripts/release/status.mjs --pr 1374` with an authenticated GitHub CLI to compare a PR with current production.

Versions and changelogs are managed with [Changesets](https://changesets.dev)
v3, following the same beta/stable model as `TinyCloudLabs/js-sdk`. Nothing in
this repo is ever published to npm.

| Unit | Path | Tag | Version |
|---|---|---|---|
| `@tinychat/frontend` | `frontend/` | `@tinychat/frontend@X.Y.Z` | shared with desktop |
| `exo-desktop` | `desktop/` | `exo-desktop@X.Y.Z` | shared with web |
| `@tinychat/backend` | `backend/` | `@tinychat/backend@X.Y.Z` | independent, stays `0.x` |

Web and desktop (and, later, mobile) are one product version: a Changesets
`fixed` group, so a changeset for either bumps both. The backend takes only
`minor` and `patch` bumps; a `major` backend changeset fails the checks.
`packages/*` (`@tinyboilerplate/*`) and `test/` are private and ignored.

**Every PR needs a changeset**; the `Changeset` PR check fails without one:

```bash
bunx changeset                                          # pick units and bumps interactively
bunx changeset --minor @tinychat/frontend -m "Describe the change"
bunx changeset add --empty                              # nothing ships (docs, CI, refactors)
```

Name the deliverable a change affects, not the library it touches: a
`packages/core` change that alters the API needs a `@tinychat/backend`
changeset.

`main` stays in Changesets pre mode (`.changeset/pre.json`, tag `beta`):

- **Beta.** After each merge that adds changesets, the `Release` workflow
  versions betas (for example `0.3.0-beta.2`), commits them to main with
  `[skip ci]`, and tags each bumped unit `<name>@<version>`. Betas do not
  deploy web or backend, and build no desktop release (run `desktop-release.yml` by hand, see Desktop releases). A major web/desktop bump is refused until someone
  runs the `Release` workflow with `confirm=major-beta`.
- **Stable.** The workflow keeps a **chore(release): release stable** PR open
  that only flips `.changeset/pre.json` to `"exit"` and records the plan in
  `.changeset/release-stable.json`; its description lists what stable would
  ship. Merging it versions the stable releases, tags them, and puts main back
  into beta pre mode. A new stable `@tinychat/frontend@X.Y.Z` tag also starts
  the mobile releases of that tag's commit: a TestFlight upload
  (`ios-testflight.yml`) and a Play internal testing release
  (`mobile-release-android.yml`); see
  [mobile/README.md](mobile/README.md#stable-releases-testflight-and-play-internal-testing).
  Stable only ships what betas already released: if the PR
  is stale (main moved on since the plan was recorded) or a changeset no beta
  has released is on main, the release is refused with recovery steps.

**Production deploys only on stable releases.** Merging the Release stable PR
makes the `Release` workflow dispatch `Deploy production` on the stable version
commit: the backend (Phala) first, then the web app (Cloudflare Pages), each only
if it got a new stable version. Web goes only after the production API proves it
serves the new backend (`/api/server-info` `backendRevision` equals the deployed
commit and `backendVersion` the released version). Betas and ordinary merges to
`main` deploy nothing to production (`main` gets a Pages preview build).
`Deploy production` is also the only manual path (the Phala workflow has no
trigger of its own). It always runs from `main` and deploys the commit it
resolves:

```bash
# Redeploy or roll back to a stable release (one side with -f backend=false / -f web=false)
gh workflow run deploy-production.yml --ref main -f tag=@tinychat/backend@0.1.1 -f web=false
# Unreleased hotfix: explicit opt-in plus the full SHA of the commit to deploy
gh workflow run deploy-production.yml --ref main -f allow_unreleased=true -f confirm_sha=<40-char SHA>
```

Release tags and the `production` branch are pushed only with the
`release-push` deploy key (rulesets let only deploy keys write them). The web
deploy fast-forwards `production`, which Pages builds as production, and the
run's final "Production state" table says what changed, including when a later
check failed. See [docs/deployment.md](docs/deployment.md) for the deploy key,
the rulesets and their residual risk.

**Cutting a stable release.** Merging the Release stable PR is the whole
release: the `Release` run tags the stable versions, then its dispatch step
runs `desktop-release.yml` (for a new stable `exo-desktop` tag) and then
`deploy-production.yml` (for new stable backend or web tags). GitHub refuses
to dispatch a disabled workflow (HTTP 422). The first refused dispatch fails
the step, and every later dispatch and the Release stable PR refresh are
skipped. Both 0.8.0 (#420) and 0.8.1 (#439) disabled both workflows, so
neither deployed production or built desktop (TC-1324). **Never disable
`release.yml`, `desktop-release.yml` or `deploy-production.yml` for a cut.**
Only these holds are needed:

1. **Freeze `main`** (no merges, coordination only) from the exact-SHA checks
   until the stable `Release` run has pushed its tags. QA and CI cover one
   SHA; a merge in between makes the stable PR stale, so the release is
   refused, or puts code nobody checked into the release.
2. **No manual `deploy-production.yml` or `desktop-release.yml` runs** while the
   `Release` run and the runs it dispatches are in progress. `Deploy production`
   has one fixed concurrency group that keeps only one pending run, so a manual
   run queued behind the dispatched one replaces (cancels) it; a manual
   `Desktop release (TinyCloud One)` run for the same tag races the dispatched one.
3. **Only if the go excludes desktop** (for example a web-only hotfix; the
   fixed group still tags `exo-desktop`): let the dispatch happen, then cancel
   the `Desktop release (TinyCloud One)` run it started (`gh run cancel <id>`) before its
   publish job. Never block it by disabling the workflow.

Immediately before the merge, every dispatched workflow must read `active`, and
`EXO_DESKTOP_SIGNING` must be set (`unsigned` or `required`; unset fails the
desktop plan job):

```bash
for w in release desktop-release deploy-production; do
  gh api repos/TinyCloudLabs/tinychat/actions/workflows/$w.yml --jq '"\(.path) \(.state)"'
done
gh variable get EXO_DESKTOP_SIGNING -R TinyCloudLabs/tinychat
```

After the merge, watch `Release`, `Deploy production` and `Desktop release (TinyCloud One)`
to the end, then check that `gh release view exo-desktop@<version>` shows a
published, latest release with the DMG, `.app.zip` and `SHA256SUMS.txt`. If the
dispatch step failed anyway, start what it didn't, with the same inputs:
`gh workflow run desktop-release.yml --ref main -f tag=exo-desktop@<version>`
and `gh workflow run deploy-production.yml --ref main -f tag=<backend tag, else
web tag> -f backend=<true|false> -f web=<true|false>`. The skipped Release
stable PR refresh comes back with the next push to main, or now with
`gh workflow run release.yml --ref main` (the tags exist, so it dispatches
nothing).

**Checks on the Release stable PR.** The `Release` workflow pushes `release/stable` and opens the
PR with `github.token`, so the PR is bot-authored and GitHub holds its `pull_request` runs
(`action_required`). The PR then shows no check runs and stays `blocked`, and the required checks never
report. Never push to `release/stable` by hand. The 0.23.15 cut went in this order:

1. Approve the held runs: list them with
   `gh api "repos/TinyCloudLabs/tinychat/actions/runs?head_sha=<PR head>" --jq '.workflow_runs[] | select(.conclusion=="action_required") | .id'`
   and approve each with `gh api -X POST repos/TinyCloudLabs/tinychat/actions/runs/<id>/approve`.
   The runs execute as attempt 2 under the bot actor.
2. Close the PR and reopen it from a maintainer account with a human identity. The `reopened` event starts a
   fresh set of runs under that account with no approval gate, and a bot attempt that is still running is
   cancelled. The fresh set is the one that attaches to the PR and reports the required checks; the 0.23.13 and
   0.23.14 stable PRs got their checks through this step alone.

Then wait for every job to settle (success or skipped) on the PR head before the merge.

`desktop/package.json` is the single source of the desktop version:
`tauri.conf.json` reads it (`"version": "../package.json"`), and the release
workflow copies it into `desktop/src-tauri/Cargo.toml` and `Cargo.lock`.
`bun run release:check` fails if they drift.

**Desktop releases.** For every new stable `exo-desktop@<version>` tag the
`Release` workflow runs `Desktop release (TinyCloud One)` **from main** with the tag as an
input. Betas are manual: a merge that versions a beta builds no desktop release,
so a release coordinator runs
`gh workflow run desktop-release.yml --ref main -f tag=exo-desktop@<version>`
(for example `exo-desktop@0.2.0-beta.3`), which is also how to retry any release. It refuses any other ref, requires the tag to point
at a commit of `main`, builds exactly that commit with the same job as desktop
CI (`.github/workflows/desktop-build.yml`) and publishes a GitHub Release with
no manual step:

- a beta (`0.2.0-beta.3`) becomes a **pre-release** titled
  `TinyCloud One 0.2.0-beta.3 (beta)`, never marked latest;
- a stable version becomes a published Release marked **latest**.

**Signing follows the `EXO_DESKTOP_SIGNING` repository variable** (see Signing
mode below): `required` signs, notarizes and staples both channels and refuses
to publish unless the build reports `signed=true`; `unsigned` publishes an
unsigned build whose title (`TinyCloud One 0.2.0-beta.3 (beta, UNSIGNED)`) and
notes say so. An unset or unknown value fails the run before anything is built.
Assets are `TinyCloud-Home_<version>_aarch64.dmg`, the matching `.app.zip` and
`SHA256SUMS.txt` (the name is the tagged commit's `tauri.conf.json`
`productName`, spaces as hyphens; releases before the rename are `Exo_...`); the notes combine the desktop and
web changelog entries of the tagged commit. A published release is never
rebuilt (cut a new version).

Only the app source comes from the tagged commit: the release tooling the
workflows run (`scripts/release`: plan, bundle config, signing verification)
is always checked out at the workflow commit (`github.workflow_sha`, main), so
releasing an older tag never runs that tag's older scripts. A beta older than
the latest stable `exo-desktop` tag on main (`0.2.0-beta.3` once `0.2.0` is
out) is refused by the plan: superseded betas are not published.

Apple needs numeric bundle versions, so every build maps the semver:

| Desktop version | `CFBundleShortVersionString` | `CFBundleVersion` (`XYYZZSSS`) |
|---|---|---|
| `0.2.0-beta.3` | `0.2.0` | `200003` |
| `0.2.0` | `0.2.0` | `200999` |
| `0.2.1-beta.0` | `0.2.1` | `201000` |

The build number grows with every beta and stable release (stage = beta
number, `999` for stable). The semver stays in the app itself, the tag, the
DMG name and the release title. `scripts/release/desktop-bundle-config.mjs`
writes the Info.plist overlay passed to `tauri build --config`, and the build
fails if the built Info.plist doesn't match.

Beta desktop builds embed the beta web app, which talks to the production API
(betas don't deploy the backend).

**Signing mode.** `Desktop release (TinyCloud One)` reads the `EXO_DESKTOP_SIGNING`
repository variable once, in its plan job, and has no default:

| Value | Build | Release |
|---|---|---|
| `required` | Developer ID signed, notarized, stapled and verified (`desktop-build.yml` with `sign: true`, `desktop-release` environment) | published only if the build reports `signed=true` |
| `unsigned` | `sign: false`: no `desktop-release` environment, no signing secret requested; ad-hoc sealed (`signingIdentity "-"`, same hardened runtime and entitlements) and the build fails unless `codesign --verify --deep --strict` accepts the app and the app in the DMG (Gatekeeper still rejects ad-hoc code) | title marked UNSIGNED; notes open with **UNSIGNED build — macOS will block it on first open. Open it once, then go to System Settings → Privacy & Security and click Open Anyway (macOS 15+). Or run: `xattr -dr com.apple.quarantine "/Applications/TinyCloud One.app"`.**; betas stay pre-releases, stables are marked latest |
| unset or anything else | nothing | the plan job fails with an error naming the two values |

The provenance checks (the workflow runs from `main`, the tag points at a
commit of `main`) apply in both modes. The variable is `required` (TC-611; the
Developer ID Application certificate of TinyCloud, Inc., team `R4QVKA785H`, is in
the `desktop-release` environment). Releases published before that stay
unsigned (published releases are never rebuilt; cut a new version). `unsigned`
remains only as a deliberate fallback, for example while a revoked certificate
is replaced:

```bash
gh variable set EXO_DESKTOP_SIGNING --body required -R TinyCloudLabs/tinychat
```

**Signing.** `required` release builds (`desktop-build.yml` with `sign: true`)
keep the Apple secrets away from every runner that runs project or third-party
build code; the job graph is in
[desktop/README.md](desktop/README.md#releases-and-signing). The secrets live only
in the `desktop-release` GitHub environment, which must allow deployments from
**`main` only** (set that up and check it before adding any secret:
[desktop/README.md](desktop/README.md#before-adding-any-signing-secret-restrict-desktop-release-to-main))
and has no required reviewer, so only `Desktop
release (TinyCloud One)` dispatched on main reaches it, and a signed release
runs unattended: the preflight right after the plan, the sign job once
the app is built. If a reviewer is added, approve from the run page or with
`gh api -X POST repos/TinyCloudLabs/tinychat/actions/runs/<run id>/pending_deployments -F 'environment_ids[]=<id>' -f state=approved -f comment=...`. Only two jobs use it, and both
check out nothing but `scripts/release` at the workflow commit: a preflight
re-checks provenance (`github.workflow_ref` is main's `desktop-release.yml`, the
workflow commit and the release commit are on freshly fetched `main`, and an
`exo-desktop@*` release tag points at the commit being built) and that every
secret is present, so a missing one fails before the build starts; the sign job
repeats both. The build job, with no environment and no secret, compiles and
bundles the app (`tauri build --no-bundle`, `tauri bundle`, ad-hoc sealed) and
hands it over as an artifact. The sign job runs no project code and no
`node_modules` binary: it imports the Developer ID certificate into a temporary
keychain, obtains the Keychain provisioning profile from Apple for betas,
and signs the app inside-out with `codesign` (no `--deep`; hardened
runtime; `desktop/src-tauri/Entitlements.plist` from the workflow commit, with
`com.apple.security.device.audio-input`), notarizes and staples it with
`notarytool`, builds the DMG with `hdiutil` and signs, notarizes and staples
that. `scripts/release/verify-desktop-signing.sh` then requires `codesign
--verify --deep --strict`, the Developer ID authority and team, the hardened
runtime, the audio-input entitlement (and no `get-task-allow`), `spctl`
accepting both as `Notarized Developer ID`, and `stapler validate` on both. The
keychain and the key are deleted before only the verified files are uploaded.
There is no unsigned fallback. Local builds stay unsigned (no identity in
`tauri.conf.json`).

Residual risk: `main` is not protected (team workflow), so anyone who can push
to `main` can change `desktop-release.yml` and reach the signing secrets. The
environment's `main`-only policy and the release-tag ruleset (see
[docs/deployment.md](docs/deployment.md)) stop tag- and branch-controlled code,
not a malicious writer. Treat write access as signing access.

Environment secrets (`desktop-release`):

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | base64 of the Developer ID Application certificate + private key, exported as `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | the `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: <Org name> (<TEAMID>)`, exactly as `security find-identity -v -p codesigning` prints it |
| `APPLE_TEAM_ID` | the 10-character Team ID |
| `APPLE_API_KEY` | App Store Connect API key ID |
| `APPLE_API_ISSUER` | App Store Connect issuer ID (UUID) |
| `APPLE_API_PRIVATE_KEY` | full contents of `AuthKey_<key id>.p8` (as is, collapsed onto one line, or base64); the sign job writes it to a temp file for beta provisioning and notarization and deletes it before uploading |
| `TAURI_SIGNING_PRIVATE_KEY` | the in-app updater's minisign key file from `tauri signer generate`; the sign job signs the updater archive with it after the keychain is deleted |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | that key's random password (never printed; minted with it) |

One-time setup (repo admin). Restrict the environment to `main` **first** and
check it before adding any secret (it had no branch policy on 2026-10-04):

```bash
repo=TinyCloudLabs/tinychat
# 1. Environment deployable from main only. Check: the last command must print ["main"].
# Required reviewer (Sam, self-review allowed): Settings > Environments > desktop-release > Required reviewers.
gh api -X PUT repos/$repo/environments/desktop-release \
  -F 'deployment_branch_policy[protected_branches]=false' \
  -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api -X POST repos/$repo/environments/desktop-release/deployment-branch-policies \
  -f name=main -f type=branch
gh api repos/$repo/environments/desktop-release/deployment-branch-policies --jq '[.branch_policies[].name]'

# 2. Developer ID Application certificate (G2 Sub-CA; only the Account Holder can create one, in the portal:
# Certificates > + > Developer ID Application, with a CSR from `openssl req -new -key <key>`). Export it with its
# private key as .p12 with a random password (openssl pkcs12 -export, or Keychain Access > Export).
base64 -i DeveloperIDApplication.p12 | tr -d '\n' | gh secret set APPLE_CERTIFICATE --env desktop-release --repo $repo
gh secret set APPLE_CERTIFICATE_PASSWORD --env desktop-release --repo $repo      # prompts
security find-identity -v -p codesigning                                         # copy the identity string
gh secret set APPLE_SIGNING_IDENTITY --env desktop-release --repo $repo --body 'Developer ID Application: <Org name> (<TEAMID>)'
gh secret set APPLE_TEAM_ID --env desktop-release --repo $repo --body '<TEAMID>'

# 3. App Store Connect > Users and Access > Integrations > App Store Connect API > Team Keys:
# a team key with Certificates, Identifiers & Profiles access for beta signing and notarytool access, note the Key ID
# and Issuer ID, download AuthKey_<id>.p8 (once).
gh secret set APPLE_API_KEY --env desktop-release --repo $repo --body '<Key ID>'
gh secret set APPLE_API_ISSUER --env desktop-release --repo $repo --body '<Issuer ID>'
gh secret set APPLE_API_PRIVATE_KEY --env desktop-release --repo $repo < AuthKey_<id>.p8

# 4. In-app updater keys (primary in desktop-release, backup in desktop-updater-backup):
# see desktop/README.md, "In-app updates". Public keys live in desktop/src-tauri/tauri.conf.json.
```

Keep the `.p12`, its password and the `.p8` in the team password manager; the
`.p8` cannot be downloaded again. Never add these as repository secrets, which
any branch's workflow can read.

## Chat Sharing

TinyCloud Chat supports read-only sharing for saved threads. The active chat
view exposes a share action after the thread has at least one message. Creating
a link:

- mints a temporary TinyCloud share session key for
  `xyz.tinycloud.tinychat/threads`;
- creates a `tinycloud.sql/read` delegation scoped to the share expiry;
- stores the encoded share payload in a `#share=` URL;
- opens the URL in a read-only shared transcript view without requiring sign-in.

The shared view enforces the thread id embedded in the share payload at the app
layer. The underlying TinyCloud grant is still a SQL read delegation for the
threads database, matching the current TinyCloud sharing primitive.

### Manual sharing verification

1. Start the local stack:

   ```bash
   bun run dev
   ```

2. Open the frontend URL shown by Vite, sign in with OpenKey, and create a chat
   with at least one message.
3. Click the share icon in the upper-right of the chat view.
4. Keep the default duration or choose another value, then click **Create
   link**. The link is copied to the clipboard and displayed in the dialog.
5. Open the copied link in a fresh browser profile or private window. It should
   show the shared transcript without prompting for sign-in.
6. Confirm the shared view is read-only: there is no composer, model picker, or
   settings surface.

Useful local checks for this code path:

```bash
bun run build:packages
bun test frontend/src/lib/tinychatShareLinks.test.ts
bun run build:frontend
bun run test:frontend
bun run lint
```

## Standalone App

This scaffold is ready to install and run on its own. It includes the app
template, shared workspace packages, root workspace config, and generated app
metadata.

```bash
bun install
bun run generate-key
bun run build
bun run test
```

`bun run generate-key` writes `BACKEND_PRIVATE_KEY` to `backend/.env`,
where the backend dev server reads it.

The root test command runs the backend tests and copied shared package tests.

The only app data route is the storage probe:

- `GET /api/probe`
- `PUT /api/probe` with `{ "value": "..." }`
- `DELETE /api/probe`

## Operational Notes

Probe delete is intentionally idempotent. The TinyCloud KV delete path can
return a successful empty/no-content response that the current SDK reports as
`Error parsing XML: no root element`. The starter treats that exact parse error
as a completed delete while still surfacing real storage, auth, and policy
errors.
