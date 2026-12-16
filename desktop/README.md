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

Prereqs: Rust stable, Bun 1.3.9, and full Xcode (not just the Command Line
Tools) with the Metal Toolchain component installed
(`xcodebuild -downloadComponent MetalToolchain`) — the local transcription
engine compiles whisper.cpp/MLX Metal shaders and SwiftPM packages. TinyCloud One desktop
is macOS-only (Apple Silicon, macOS 14.2+), because the default `transcription`
feature targets Core Audio process taps and Metal; CI builds macOS only.
Use `cargo check --no-default-features` to check the shell on other platforms.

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
- On Apple Silicon, `src-tauri/build.rs` runs `cohere-asr/build-helper.sh`,
  which builds the Cohere Transcribe 2.0 helper (`exo-cohere-asr`, MLX) with
  xcodebuild and stages it in `src-tauri/bin/` and MLX's shaders in
  `src-tauri/resources/mlx-swift_Cmlx.bundle` (both git-ignored).
  `src-tauri/tauri.macos.conf.json` bundles them as
  `Contents/MacOS/exo-cohere-asr` and `Contents/Resources/mlx-swift_Cmlx.bundle`.
  `cohere-asr/build-helper.sh --test` runs the helper's unit tests. See
  `cohere-asr/PROVENANCE.md` and `cohere-asr/THIRD_PARTY_NOTICES.md`.

`bun run build:desktop` produces installers with local transcription enabled
(builds the frontend first with production env: `VITE_BACKEND_URL=https://api.tinycloud.chat`).

## Desktop recorder and local Whisper

The shared recorder is the desktop recording flow. It writes crash-recoverable
segments under TinyCloud One's app-data vault, imports them into a mono 16 kHz, 64 kbps
note file, and exposes bounded file reads to the webview for uploads. The
System audio setting defaults on: enabled segments mix microphone and system
audio; disabled segments record the microphone alone. Pause releases the mic.

The `transcription` Cargo feature is enabled by default. It supplies the
anarlog MIT transcription, local-stt, settings and audio-actual plugins.
`tauri-plugin-transcription` records segments and runs batch Whisper after a
note stops. `tauri-plugin-local-stt` manages model downloads and the local
Whisper server. The shared server lease gives recording priority over Whisper
jobs. The frontend stores the note and transcript through the shared recorder
store and upload path; the desktop-only cloud capture uploader was retired.

The webview gets only the commands it needs through
`src-tauri/capabilities-transcription/transcription.json`. The capture and
file commands are declared in `build.rs`. Native recorder state and its model
download listener start on the first recorder command; a corrupt settings
file returns an error from the command instead of blocking app launch.

Whisper models download into `models/stt/` under TinyCloud One's app-data dir. The
vendored model downloader retries and resumes partial downloads and checks
size and CRC32 before installation. The vendored Whisper transcription code
reports work during receive, decode, VAD and inference, so long quiet notes do
not look stalled. Its supported maximum is eight hours.

The webview cannot invoke the transcription plugin's `start_capture` or
`start_transcription`, nor the retired local capture/transcription commands.
It also lacks plugin device/state/model-download grants. The main capability
enumerates core APIs without menu or tray, and denies `core:image:from_path`,
so an icon path cannot read an arbitrary local file. Native recorder capture
reserves fresh session folders beneath the current vault's `sessions/`
directory, rejecting symlinks and collisions before any batch-only capture.
On-device transcription takes identifiers, not a webview-selected audio path
or URL: native code resolves regular audio without following symlinks, starts
its own in-process Whisper server, validates the loopback URL, and forces the
Whisper provider. The upstream server start/stop grants remain for the
recorder's existing model lease; TC-927 will replace them with a native
lifetime lease to close the same-host stale-port race.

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
             -> temporary keychain -> codesign inside-out (no --deep) -> notarytool + stapler (app)
             -> hdiutil DMG -> codesign -> notarytool + stapler (DMG) -> verify-desktop-signing.sh
             -> keychain and key deleted -> updater .app.tar.gz of the stapled app, signed with the updater key
             -> upload the verified DMG + app + updater archive and .sig
```

| Job | Environment | Secrets | Runs project code? |
|---|---|---|---|
| `preflight` | `desktop-release` (signed releases only) | all 9, presence and shape only | no (`scripts/release` at the workflow commit) |
| `build` | none | none | yes |
| `sign` | `desktop-release` when signing | step-scoped: certificate + password and identity (keychain, codesign), API key (notarytool), team (verify), updater key + password (updater signature) | no (`scripts/release` and `Entitlements.plist` at the workflow commit; Apple's tools and Node built-ins) |

Every secret reference is `${{ inputs.sign && secrets.<NAME> || '' }}`, so CI
and unsigned releases never resolve one. The entitlements the app is signed with
come from the workflow commit, not from the built tree.

**Dry run.** CI (`desktop.yml`, on every desktop change and every change to
`scripts/release/desktop-*` or `verify-desktop-signing.sh`) and
`EXO_DESKTOP_SIGNING=unsigned` releases run the sign job with no environment and
no secret: it unpacks the build's app, re-seals it ad-hoc through the same
inside-out `codesign` path, builds and mounts the DMG with `hdiutil`, and signs
the updater archive with a throwaway key and writes a `latest.json` from it. It
uploads nothing; unsigned releases publish the build job's artifact (no updater
archive, no `latest.json`).

### In-app updates

The app updates itself from signed stable releases (TC-4275;
`src-tauri/src/desktop_update.rs`, `tauri-plugin-updater`). It checks
`https://github.com/TinyCloudLabs/tinychat/releases/latest/download/latest.json`
at launch and every 4 hours, downloads a newer version in the background,
verifies its minisign signature against a public key it trusts (and that the
signature names the announced version), then shows "Restart to update". It
trusts two keys in `src-tauri/tauri.conf.json`: `plugins.updater.pubkey`, the
key releases are signed with, and `plugins.updater.backupPubkey`, an offline
key kept only for rotation (the signature's key id picks which one verifies it).
The offer is never shown while a recording is in
progress (live, paused, starting, stopping or still finishing): it waits until
recording is idle, and is withdrawn if one starts. Restart installs and relaunches;
“Later” hides the notification until a newer version is downloaded or the app restarts.
To use the downloaded version after dismissing the notification, choose
**TinyCloud One → Check for Updates… → Restart to update**. This works offline
when the verified update is ready and recording is idle. If no update is
ready to install, the menu checks for a release to download as before.
Updater errors are only logged. The webview gets no `updater:` permission: only
`desktop_update_status` and `desktop_update_restart`, which refuse while recording.

Releases: the sign job of a stable signed release tars the stapled app
(`desktop-signing.sh updater-archive`) and signs it with the primary key
(`scripts/release/desktop-updater.mjs sign`, which refuses the placeholder public
key or a key that is not the built app's `plugins.updater.pubkey`). The publish
job attaches `<prefix>.app.tar.gz` and `latest.json` (`desktop-updater.mjs
manifest`, which re-verifies the signature). Signed betas get no updater archive
at all (a public, updater-signed beta could otherwise be served to stable
installs by anyone able to write a `latest.json`), and betas and unsigned
releases publish neither, so there is no beta update channel: GitHub's `latest`
never points at a pre-release. Only Apple Silicon (`darwin-aarch64`) is built.

Installs from before the updater need **one** manual update, from the release's
DMG or `desktop/scripts/exo-update.sh`; from then on updates are automatic.

**Minting the updater keys (once; done on 2026-11-24).** Without minted keys,
`tauri.conf.json` carries `PLACEHOLDER-…` public keys and every signed release
fails at "Sign the updater archive". Keys are made by
`scripts/release/desktop-updater.mjs generate` (Node built-ins only), in
`tauri signer generate`'s format and scrypt limits: unlike the Tauri CLI, which
only takes the password as `-p`, it reads the password from a 0600 file or stdin,
so the password never appears in any process's arguments or environment. It
re-reads the key with the password before printing the public key. The primary
key and its random password go straight from files into the two
`desktop-release` secrets and are never printed (only the public key is). While
they exist, the 0600 files in the `mktemp -d` directory are readable by other
processes of the same user. That window is accepted on the shared agent host:
it has no agent-free user, and same-user agents already hold `gh` credentials
that could set the secret directly. Keep it short: the steps below create,
store, `shred` and `rm -r` in one go.

```bash
repo=TinyCloudLabs/tinychat
umask 077
d=$(mktemp -d /var/tmp/tauri-updater-key.XXXXXX)
openssl rand -base64 32 | tr -d '\n' > "$d/password"
node scripts/release/desktop-updater.mjs generate --dir "$d/key" --password-file "$d/password" > /dev/null
gh secret set TAURI_SIGNING_PRIVATE_KEY --env desktop-release --repo $repo < "$d/key/updater.key"
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env desktop-release --repo $repo < "$d/password"
cat "$d/key/updater.key.pub"; echo   # public: the value for plugins.updater.pubkey in tauri.conf.json
shred -u "$d/key/updater.key" "$d/password" 2>/dev/null || rm -P "$d/key/updater.key" "$d/password" 2>/dev/null || rm -f "$d/key/updater.key" "$d/password"
rm -rf "$d"
```

**Custody as decided on 2026-11-24 (Sam; review on 1 Dec).** Both keys are
minted on the agent host. The primary is in `desktop-release`. The backup is in
its own environment, `desktop-updater-backup`, under the same two secret names,
deployable from `main` only and referenced by no workflow until a rotation. This
covers a lost primary, not a GitHub compromise: anything merged to `main` can
read both. Sam asked for an escrow copy of both keys in TinyCloud Secrets. The
first pair (key ids `D86514AC959D2F47` and `9C8A2687696A53DA`) has none, so no
stable desktop release may ship until an escrowed re-mint replaces it in
`tauri.conf.json` and in both environments. The backup is minted the same way
as the primary, after restricting the new environment to `main`. A new
environment has no branch policy, and then a workflow pushed on any branch
could read it:

```bash
gh api -X PUT repos/$repo/environments/desktop-updater-backup --input - <<'EOF'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
gh api -X POST repos/$repo/environments/desktop-updater-backup/deployment-branch-policies -f name=main -f type=branch
gh api repos/$repo/environments/desktop-updater-backup/deployment-branch-policies --jq '[.branch_policies[].name]'   # ["main"]
# then the block above with d=… for the backup, --env desktop-updater-backup, and backupPubkey
```

**Offline backup (the stronger custody).** The backup key never goes into GitHub
or onto the agent host. Mint it on a
machine you control (a checkout of this repo and Node are enough; nothing is
installed). `rm -P` and `shred` do not reliably erase anything on APFS or an
SSD, so on a Mac mint into a RAM disk, which never touches the disk (these macOS
commands are not run by CI):

```bash
umask 077
dev=$(hdiutil attach -nomount ram://65536 | tr -d '[:space:]')
diskutil erasevolume HFS+ updaterkeys "$dev" > /dev/null
d=$(mktemp -d /Volumes/updaterkeys/backup.XXXXXX)
openssl rand -base64 32 | tr -d '\n' > "$d/password"
node scripts/release/desktop-updater.mjs generate --dir "$d/key" --password-file "$d/password" > /dev/null
cat "$d/key/updater.key.pub"; echo   # public: the value for plugins.updater.backupPubkey
# Escrow now (below), then:
hdiutil detach "$dev"
```

Escrow: two copies of the key file, on two encrypted drives kept in different
places, and the password in a password manager, never next to a key copy. At
least two people should be able to reach a key copy and the password (no single
point of failure). Drill once a year and before the first stable release: on
the offline machine, `TAURI_SIGNING_PRIVATE_KEY="$(cat updater.key)"
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat password)" node
scripts/release/desktop-updater.mjs sign --archive <any file> --version 0.0.0
--pubkey "<backupPubkey>"` must print `Signed …`; that proves the copy and the
password still decrypt to the trusted key.

**Optional: mint both on your own Mac.** Run the RAM-disk steps for each key
(`primary.XXXXXX` and `backup.XXXXXX`). Store the primary with
`gh secret set TAURI_SIGNING_PRIVATE_KEY --env desktop-release --repo TinyCloudLabs/tinychat < "$d/key/updater.key"`
and `gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env desktop-release --repo TinyCloudLabs/tinychat < "$d/password"`
before the detach. Escrow it like the backup if the team wants a second copy.
Then no agent host ever holds either key.

Put both public keys (one base64 line each) in `plugins.updater.pubkey` and
`plugins.updater.backupPubkey` in a PR. The build (`desktop-bundle-config.mjs`)
accepts two placeholders, or two minisign keys with different key ids. It
refuses a minted primary with a placeholder backup, and the same key twice.

**Rotation drill, before the first stable release with real keys.** The unit
tests cover routing and verification, not the app's second check with the
backup key. Run it end to end once with throwaway keys:
1. Build the app with a `tauri build --config` overlay that sets
   `plugins.updater.pubkey` and `backupPubkey` to two throwaway keys and points
   `endpoints` at a local `latest.json` (`dangerousInsecureTransportProtocol` for
   `http://localhost`).
2. Serve an archive of a higher version signed with the throwaway **backup**
   key (`desktop-updater.mjs sign`, then `manifest`).
3. Check that the app offers "Restart to update" and installs.
4. Serve one signed by a third key and check that the app logs `not signed by a
   key this app trusts` and downloads nothing.

**Rotating (primary lost or leaked): promote the backup.**
1. Make the backup key the signing key. If the backup is offline, set the two
   `desktop-release` secrets to it. If it is in `desktop-updater-backup`, GitHub
   cannot hand it back: in the rotation PR, move "Sign the updater archive"
   (which needs only the two `TAURI_SIGNING_*` secrets) into its own job that
   runs in `desktop-updater-backup` and is gated like the sign job. That
   environment then holds the primary key for later releases.
2. In the same PR, move the backup public key into `plugins.updater.pubkey` and
   put a newly minted key in `plugins.updater.backupPubkey`, stored offline or in
   a new main-only environment.
3. Release. Every install already trusts the backup key, so it takes that release
   with no manual step. From then on it trusts the new pair only, no longer the
   old primary.

Until that release is installed, a leaked primary can still sign updates the old
installs accept, so cut the rotation release first.

**Backup leaked:** release with the primary unchanged and a newly minted
`backupPubkey` (signed with the primary as usual), right away. Until installs take
it, the leaked backup can sign updates they accept.

**If both keys are lost:** installs need one manual update to a build carrying
new keys.

**On any suspected compromise:**
1. Stop releases: disable `desktop-release.yml` (`gh workflow disable`) and remove
   people and apps that no longer need write or `desktop-release` environment
   access.
2. Audit every release's assets and `latest.json`
   (`gh release view <tag> --json assets`, plus the signature's key id and
   version). Delete any rogue `latest.json` or archive, which stops installs from
   being offered it.
3. Rotate as above, and rotate any `gh` tokens on the hosts involved.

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
`KLLY4KJK58`), plus the two updater secrets since 2026-11-24.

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
