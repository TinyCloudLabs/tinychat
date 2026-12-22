# TinyCloud One desktop

Desktop app for **TinyCloud One** (exo.tinycloud.xyz) — the TinyCloud chat product,
wrapped in [Tauri 2](https://v2.tauri.app) around the existing `frontend/`
React app, with local meeting transcription from
[fastrepl/anarlog](https://github.com/fastrepl/anarlog)'s MIT-licensed plugins.

## Layout

- `src-tauri/` — Rust shell (`productName: TinyCloud One`, identifier `xyz.tinycloud.exo`).
  - `tauri.conf.json` points `devUrl` at the frontend Vite dev server
    (`http://localhost:5186`) and `frontendDist` at `frontend/dist`, so the
    desktop app is the same SPA that ships to the web.
- `scripts/gen-icons.mjs` — placeholder icon generator (PNG/ICO/ICNS, no deps).
  Replace with real branding: `bunx tauri icon <1024x1024.png>`.

## Develop

```sh
bun install                 # repo root
bun run dev:desktop         # = tauri dev (transcription enabled by default)
```

Prereqs: Rust stable, Bun 1.3.9, and Xcode on macOS (for Apple Speech and Core Audio SwiftPM packages). TinyCloud One desktop targets macOS 14.2+ (Apple Silicon and Intel) and Linux for `tstt` local transcription; the default `transcription` feature enables Core Audio process taps on macOS.
Use `cargo check --no-default-features` to check the shell without native audio capture.

Build notes:

- The vendored `swift-rs` (`desktop/vendor/swift-rs`) forces SwiftPM's
  `native` build system; Xcode 27's default `swiftbuild` hides the Swift
  bridge symbols from the release link. See its `PROVENANCE.md`.
- `src-tauri/.cargo/config.toml` forces an empty `POSTHOG_API_KEY`: anarlog's
  transitive analytics crate reads it at compile time, and TinyCloud One never
  registers that plugin or embeds a vendor key. Cargo only reads this file
  when run under `desktop/src-tauri` (the tauri CLI does).
- `[profile.release.build-override] strip = "none"` works around macOS 27
  rejecting stripped proc-macro dylibs (rust-lang/rust#157750).
- Local downloadable models (`Cohere Transcribe 2.0`, `Cohere Transcribe 2.0 Nano`,
  and `Parakeet TDT 110M (English)`) compile and run in-process through
  `desktop/tstt-engine` (`third_party/tstt`, C99 with runtime ARM64/x86 SIMD
  dispatch) alongside OS-native Apple Speech (`SpeechAnalyzer` on macOS 26+).

`bun run build:desktop` produces installers with local transcription enabled
(builds the frontend first with production env: `VITE_BACKEND_URL=https://api.tinycloud.chat`).

## Desktop recorder and local transcription

The shared recorder is the desktop recording flow. It writes crash-recoverable
segments under TinyCloud One's app-data vault, imports them into a mono 16 kHz, 64 kbps
note file, and exposes bounded file reads to the webview for uploads. The
System audio setting defaults on: enabled segments mix microphone and system
audio; disabled segments record the microphone alone. Pause releases the mic.

The `transcription` Cargo feature is enabled by default. It supplies the
anarlog MIT transcription, settings and audio-actual plugins together with
`desktop/tstt-engine`. `tauri-plugin-transcription` records segments and runs
OS-native Apple Speech on macOS 26+. Downloadable local models (`Cohere Transcribe 2.0`
on `>= 12 GiB` RAM, `Cohere Transcribe 2.0 Nano`, and `Parakeet TDT 110M (English)`)
download into `models/tstt/` under TinyCloud One's app-data dir with pinned
SHA-256 verification and run in-process through `tstt-engine`.

The webview gets only the commands it needs through
`src-tauri/capabilities-transcription/transcription.json`. The capture and
file commands are declared in `build.rs`. Native recorder state starts on the
first recorder command; a corrupt settings file returns an error from the
command instead of blocking app launch.

The webview cannot invoke the transcription plugin's `start_capture` or
`start_transcription`, nor the retired local capture/transcription commands.
It also lacks plugin device/state grants. The main capability enumerates core
APIs without menu or tray, and denies `core:image:from_path`, so an icon path
cannot read an arbitrary local file. Native recorder capture reserves fresh
session folders beneath the current vault's `sessions/` directory, rejecting
symlinks and collisions before any batch-only capture. On-device transcription
takes identifiers, not a webview-selected audio path or URL: native code
resolves regular audio without following symlinks and runs Apple Speech or
in-process `tstt-engine` directly with SHA-256 weight verification.

`EXO_IPC_SELFTEST=1 bun run dev:desktop` probes the real webview ACL in
debug builds. macOS CI runs `cargo test --release --lib --locked`, launches a
release-profile app with `ipc-selftest` against an isolated vault, and requires
its `[EXO_IPC_SELFTEST] ALL PASSED` sentinel with no FAIL/TIMEOUT lines. CI
also fails when generated permissions (including untracked files) differ from
the committed tree. Ordinary release builds compile the self-test out.

The same self-test opens the in-app child WebView on `https://example.com/`, asks it for the microphone,
and requires the request to be refused by the guard in `src/in_app_media_guard.rs`, so that run needs
network access.

The vault lives under `~/Library/Application Support/xyz.tinycloud.exo` in
both dev and release builds. TinyCloud One's vendored anarlog storage crate uses the
host bundle identifier, so it does not share an upstream app's vault. A
`vault_path` in TinyCloud One's own `global.json` or `CHAR_VAULT_BASE` can redirect it.

macOS prompts for microphone and system-audio capture when those sources are
used. `Entitlements.plist` grants audio input to signed bundles.

### Start recording from anywhere

TinyCloud One registers a global shortcut, **⌘⇧⌥R** (Command-Shift-Option-R;
Ctrl+Shift+Alt+R on other platforms), as soon as it launches. No setup is
needed. Three modifiers keep it clear of common bindings such as ⌘⇧R (a
browser's hard reload) and ⌘⇧5 (the system screen recorder). The menu-bar icon
(a record symbol) has **Start recording** and **Open TinyCloud One**.

The shortcut and **Start recording** bring the main window forward, hold a
start request natively and emit `exo://recorder-start-requested`. The recorder
(`RecorderProvider`, via `frontend/src/capture/recorder/recordShortcut.ts`)
claims the request with `recorder_take_start_request`, once when it starts
listening and again on each event, so a press made while the webview is still
loading is not lost and a press is handled at most once. A request expires
after 15 seconds. The recorder handles a claimed request like its Record button:
it starts a recording through the same disclosures and native capture path and
opens the recorder, or just opens the recorder when a recording or its receipt
is already showing. If the recorder is not ready yet, the request waits up to
15 seconds for it. **Open TinyCloud One** only brings the window forward. If
another app already owns the shortcut, TinyCloud One logs a warning and the
menu-bar item still works.

Both are registered in Rust (`src-tauri/src/record_launch.rs`). The webview
gets only `recorder_take_start_request`, which returns whether a request was
waiting. No capability grants the global-shortcut or tray commands to the
webview, and the IPC self-test checks that `plugin:global-shortcut|register`,
`plugin:global-shortcut|unregister_all` and `plugin:tray|new` stay denied.

## Native transcription eval (A2)

`desktop/Cargo.toml` is a separate Linux evaluation workspace; the Tauri app
keeps its own manifest and lockfile under `src-tauri/`. The runner uses the
shared `local-transcription` mono importer and the production
`owhisper-client`/`TranscribeService` path. Run the single synthetic smoke
fixture and score the production-import response with A1:

```sh
cargo run --release --locked --manifest-path desktop/Cargo.toml -p transcript-quality-runner -- \
  --fixture desktop/eval/transcript-quality/smoke \
  --model <model.bin> --input mono --vocabulary off --output <run-dir>
bun desktop/eval/transcript-quality/score-smoke.ts \
  desktop/eval/transcript-quality/smoke <run-dir>
```

The runner reads the production `systemAudio` toggle from the fixture's
`spec.json` and records it in `run.json`. The supported model filenames are
`ggml-small-q8_0.bin` (`QuantizedSmall`) and
`ggml-large-v3-turbo-q8_0.bin` (`QuantizedLargeTurbo`); `request.model` records
the same WhisperModel ID that the desktop client sends. `smoke/` is excluded
from A3's `fixtures/` baseline and G18 fixture namespace.

Use the release profile for eval runs: the shipped app uses it too, and the
Whisper C++ build and G17 runtime metrics differ under debug assertions.

The app and runner both construct the native request with
`RequestSpec::production`; macOS release tests verify the app's mapping to
`TranscriptionParams` (language, keywords, model, and WhisperLocal provider).

The glossary file is data only; production keywords remain empty until E.
`bun desktop/eval/transcript-quality/check-workspace-sync.ts <closure.json>`
checks both manifests' patch targets and build profiles and both lockfiles.
Each package in the eval dependency closure must have the same name, version,
source and checksum in the app closure; path packages must also resolve to the
same manifest path. Shared packages cannot enable features absent from the app.
The only allowed eval-only package is anarlog's test-data crate `data`;
app-only feature-unified packages are allowed.

On Linux, the CPU runner must match the app's enabled features on
`whisper-local`, `transcribe-whisper-local`, `audio-chunking`,
`exo-local-transcription`, `whisper-rs`, and `whisper-rs-sys`, except for the
explicit Metal/accelerator features listed in the checker. On macOS, run the
runner with `--release --features metal` and check exact feature equality with
`bun desktop/eval/transcript-quality/check-workspace-sync.ts --platform macos
<closure.json>`. Unexpected features or package drift fail either check.
The checker requires `src-tauri/.cargo/` to contain only `config.toml`,
whose sole table and key are `[env] POSTHOG_API_KEY`. Extra app config
files (including extensionless `config`) and any eval-workspace `.cargo/`
files fail parity: Cargo build, target, profile and patch overrides can
otherwise change shipped code without changing the runner.

## Content-Security-Policy

Built apps (`tauri build`, including `--debug`) serve the frontend with the
policy in `src-tauri/tauri.conf.json` → `app.security.csp`. `tauri dev` loads
the Vite dev server directly and applies no CSP.

- `script-src 'self' 'wasm-unsafe-eval'`: only the bundled scripts (Tauri adds
  a hash for each bundled script and for the inline theme script in
  `index.html`); the TinyCloud SDK instantiates its WASM (a bundled asset,
  fetched under `connect-src 'self'`), which needs `'wasm-unsafe-eval'`. No
  `eval`, no remote scripts.
- `style-src 'self' 'unsafe-inline'`: the OpenKey SDK and UI libraries insert
  `<style>` elements at runtime. `dangerousDisableAssetCspModification: ["style-src"]`
  stops Tauri from adding a `'nonce-...'` for `index.html`'s inline `<style>` tag
  (which would cause the WebView to ignore `'unsafe-inline'` and block runtime
  `<style>` tags such as OpenKey's modal), while leaving `script-src` asset
  hashing enabled.
- `connect-src` lists every origin the bundled frontend fetches: Tauri IPC
  (`ipc:`, `http://ipc.localhost`), the backend (`api.tinycloud.chat`), the
  TinyCloud node, fallback node and location registry, OpenKey
  (`openkey.so`, `api.openkey.so`), model verification (`api.redpill.ai`,
  `rpc.ata.network`, `search.sigstore.dev`, Tinfoil's two GitHub proxies), and
  the browser-side connectors (Fireflies GraphQL; Google Drive, Docs and Meet
  APIs), and AssemblyAI (`api.assemblyai.com`), which Upload audio calls
  directly with the user's own key when they choose that engine (deleting the
  finished transcript goes through the backend, as AssemblyAI's CORS allows no
  DELETE). Local
  recording talks to its plugins over IPC only. The frontend's Private engine
  PUTs audio to the production ptx-batch origin (`VITE_EXO_PTX_UPLOAD_ORIGIN`).
- `frame-src https://openkey.so`: the OpenKey sign-in/approval iframe.
- `img-src` allows `https:`, `data:` and `blob:` (chat markdown and avatars);
  `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`.

A feature that fetches a new origin from the webview must add it to
`connect-src`; a build pointed at a different backend, node or OpenKey host
(other `VITE_*` values) must change the policy to match. Blocked requests show
up as `securitypolicyviolation` events and console errors in Web Inspector
(debug builds).

## Releases and signing

Releases come from `Desktop release (TinyCloud One)` (`.github/workflows/desktop-release.yml`),
dispatched from `main` for every `exo-desktop@<version>` tag; versions, channels,
the `EXO_DESKTOP_SIGNING` switch and the secrets are in the root
[README](../README.md) ("Desktop releases", "Signing mode", "Signing"). The build
and the signing are `.github/workflows/desktop-build.yml`, in three jobs, so the
Developer ID certificate and the App Store Connect key are never on a runner that
runs project or third-party build code:

```
preflight  [desktop-release; sign: true only; ubuntu]   checkout scripts/release @ workflow_sha only
             desktop-signing.sh provenance (main's desktop-release.yml, workflow + release commit on main, exo-desktop tag)
             desktop-signing.sh check (all 9 secrets present) -> fails in seconds, before any macOS minute
  └─ build  [no environment, no secret, every mode]     bun install, Vite, cargo + every build script, tauri build --no-bundle,
             tauri bundle (ad-hoc sealed, hardened runtime, Entitlements.plist) -> Info.plist + seal checked
             -> artifact: DMG + ditto-zipped <productName>.app
       └─ sign  [desktop-release when sign: true; dry run otherwise]
             checkout scripts/release + desktop/src-tauri/Entitlements.plist @ workflow_sha only; no bun, cargo, tauri,
             node_modules (node runs only desktop-updater.mjs, Node built-ins only)
             provenance + secrets again -> unpack (archive digest, bundle id, versions, exec bit, no symlink out of the app)
             -> temporary keychain -> Developer ID profile (beta) -> codesign inside-out (no --deep) -> notarytool + stapler (app)
             -> hdiutil DMG -> codesign -> notarytool + stapler (DMG) -> verify-desktop-signing.sh
             -> keychain and key deleted -> updater .app.tar.gz of the stapled app, signed with the updater key
             -> upload the verified DMG + app + updater archive and .sig
```

| Job | Environment | Secrets | Runs project code? |
|---|---|---|---|
| `preflight` | `desktop-release` (signed releases only) | 9 required; presence and shape only | no (`scripts/release` at the workflow commit) |
| `build` | none | none | yes |
| `sign` | `desktop-release` when signing | step-scoped: certificate + password and identity (keychain, codesign), team and API key (beta provisioning), API key (notarytool), team (verify), updater key + password (updater signature) | no (`scripts/release` and `Entitlements.plist` at the workflow commit; Apple's tools and Node built-ins) |

Every secret reference is `${{ inputs.sign && secrets.<NAME> || '' }}`, so CI
and unsigned releases never resolve one. The entitlements the app is signed with
start from the workflow commit, not from the built tree.

**Keep Voiceprints connected across restarts.** Signed betas use the existing
App Store Connect team key to [reuse](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-profiles)
or [create](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-profiles)
a Developer ID profile. No profile secret is needed. The key must have access to
Certificates, Identifiers & Profiles, and `xyz.tinycloud.exo` must be an
explicit Mac-compatible App ID on the team. Normal releases require an existing
registration. The job never changes capabilities, replaces certificates or
revokes profiles. It checks the team, App ID, signing certificate and expiration
before embedding the profile.
Failure stops the beta. Stable releases retain the original entitlements.
The beta claims only its own App ID and team for the
[macOS Data Protection Keychain](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains),
not a shared group. Ad-hoc builds cannot persist Voiceprint renewal credentials.
There is no fallback to the legacy file Keychain or preferences.

**Initial registration only.** With explicit Apple team approval, a signed beta
dispatch can set `register-app-id` to `xyz.tinycloud.exo`. This is a real
release, not an inspection. Only the first attempt can register an absent ID,
after verifying the original Mac team and its Developer ID certificate. An
ambiguous or incompatible response stops the release. If interrupted, inspect
the ID before continuing. Reruns cannot register it.

To check whether the release key can see the exact Mac App ID, run
`gh workflow run desktop-release.yml --ref main -f tag=exo-desktop@<version> -F inspect-app-id=true`
with an unpublished, non-superseded beta tag and signing set to `required`.
Add `-F inspect-mobile-id=true` alongside `-F inspect-app-id=true` to check
whether Apple's registration for `xyz.tinycloud.home` supports macOS instead.
The mobile option alone is rejected. Signing always uses `xyz.tinycloud.exo`.
This runs only the plan and a read-only signing preflight. It does not create a
profile, change registration, build the app or publish a release.

The renewal item requires a device passcode, is not synchronized or backed up,
and is bound to One's local app data. Replacing the app bundle keeps that
data; deleting One's local data requires reconnecting Voiceprints.

**Dry run.** CI (`desktop.yml`, on every desktop change and every change to
`scripts/release/desktop-*` or `verify-desktop-signing.sh`) and
`EXO_DESKTOP_SIGNING=unsigned` releases run the sign job with no environment and
no secret: it unpacks the build's app, re-seals it ad-hoc through the same
inside-out `codesign` path, builds and mounts the DMG with `hdiutil`, and signs
the updater archive with a throwaway key and writes a `latest.json` from it. It
uploads nothing; unsigned releases publish the build job's artifact (no updater
archive, no `latest.json`).

### In-app updates

The Mac app updates itself from signed stable releases (TC-4275;
`src-tauri/src/desktop_update.rs`, `tauri-plugin-updater`). It checks
`https://github.com/TinyCloudLabs/tinychat/releases/latest/download/latest.json`
at launch and every 4 hours, downloads a newer version in the background,
verifies its minisign signature against a public key it trusts (and that the
signature names the announced version), and surfaces **Restart to update**.

Users can also trigger a check and install directly in-app from:
- the `Update available (vX.Y.Z)` footer build line (`Update` / `Restart to update`),
- **TinyCloud One → Check for Updates…** in the menu bar,
- **Settings → Check for Updates**, and
- the in-app update toast when a verified download is ready.

Download progress streams live into the build line and dialog. While a recording
is in progress (live, paused, starting, stopping, or still finishing), restarts
are blocked and the UI says to finish recording first. Clicking **Later** hides
the toast for that version; reopening **Check for Updates…** or clicking
**Restart to update** in the build line still installs the verified download,
even offline.

The app trusts two minisign public keys in `src-tauri/tauri.conf.json`:
`plugins.updater.pubkey` (active signing key) and `plugins.updater.backupPubkey`
(offline/rotation key). The signature's minisign key id picks which trusted key
verifies the update; untrusted key ids are refused before download. The webview
receives no `updater:` plugin permissions—only `desktop_update_status`,
`desktop_update_check`, and `desktop_update_install`.

Releases: the sign job of a stable signed release tars the stapled app
(`desktop-signing.sh updater-archive`) and signs it with the primary key
(`scripts/release/desktop-updater.mjs sign`, which verifies the signing key
matches `plugins.updater.pubkey`). The publish job attaches `<prefix>.app.tar.gz`
and `latest.json` (`desktop-updater.mjs manifest`, which re-verifies the
signature). Signed betas and unsigned releases publish neither, so installed
apps only auto-update across signed stable releases. Only Apple Silicon
(`darwin-aarch64`) is built.

Installs from before this updater need one manual update from the release's DMG
or `desktop/scripts/exo-update.sh`; after that, signed stable updates install
in-app.

**Generating and rotating updater keys.** `scripts/release/desktop-updater.mjs
generate` creates Tauri-compatible minisign keys using Node built-ins only,
reading the password from a `0600` file or stdin so it never appears in process
arguments or environment variables. Store the primary key and password as
`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` in the
`main`-only `desktop-release` environment, and keep the backup key separate for
rotation (`plugins.updater.backupPubkey`). `desktop-bundle-config.mjs` requires
either two placeholders or two distinct Ed25519 minisign keys.

To verify backup rotation end to end with throwaway keys before a rotation:
1. Build with a `tauri build --config` overlay trusting two throwaway keys and
   pointing `endpoints` at a local `latest.json`.
2. Serve a higher-version archive signed with the throwaway backup key and
   confirm the app offers **Restart to update** and installs.
3. Serve an archive signed with an untrusted third key and confirm nothing is
   downloaded.

To rotate keys, promote the backup key into `plugins.updater.pubkey` and the
signing environment, add a newly generated `plugins.updater.backupPubkey`, and
publish a stable release so existing installs move to the new key pair
automatically.

### Before adding any signing secret: restrict `desktop-release` to main

The `desktop-release` environment must be deployable from `main` only **before**
any secret is added. Otherwise a workflow pushed on any branch could name
`environment: desktop-release` and read the Developer ID certificate. On
2026-10-04 it had no deployment-branch policy (`deployment_branch_policy: null`)
and no secrets. Restrict it (repo admin), the same way as `android-release` in
[mobile/README.md](../mobile/README.md):

```sh
repo=TinyCloudLabs/tinychat
gh api -X PUT repos/$repo/environments/desktop-release \
  -F 'deployment_branch_policy[protected_branches]=false' \
  -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api -X POST repos/$repo/environments/desktop-release/deployment-branch-policies \
  -f name=main -f type=branch
```

Check it before adding the secrets:

```sh
gh api repos/$repo/environments/desktop-release --jq .deployment_branch_policy
# {"custom_branch_policies":true,"protected_branches":false}
gh api repos/$repo/environments/desktop-release/deployment-branch-policies --jq '[.branch_policies[].name]'
# ["main"]
```

Then add the 7 secrets (root README, "Signing", one-time setup) and set
`EXO_DESKTOP_SIGNING` to `required`. Done for TC-611 on 2026-11-10: the
environment is `main`-only, has no required reviewer, and holds the 7 secrets
(Developer ID Application: TinyCloud, Inc. (R4QVKA785H); App Store Connect key
`KLLY4KJK58`), plus the two updater secrets (`TAURI_SIGNING_PRIVATE_KEY`,
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) since 2026-11-24.

## Known constraints

- **Sign-in:** OpenKey **email** sign-in (one-time code) works inside TinyCloud One's
  webview, including the capability consent, and the session survives
  relaunch. Passkeys inside the ad-hoc-signed app are not expected to work
  (WebAuthn in a third-party WKWebView needs an associated domain). Local
  recording is shown only with a signed-in space so a finished transcript can
  be saved; offline save/export is not implemented.
- **Web deploy rename** (tinycloud.chat → exo.tinycloud.xyz) is intentionally
  not part of this scaffold: it touches the Cloudflare Pages project,
  production env vars, and the backend CORS/hostname config.
- **Licensing:** only anarlog's MIT layer is used (`plugins/**`, `crates/**`).
  Nothing under anarlog's `enterprise/` (commercially licensed) is vendored or
  depended on.
