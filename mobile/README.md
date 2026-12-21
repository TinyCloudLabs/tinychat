# TinyCloud One mobile

iOS and Android app for **TinyCloud One**, wrapped in [Capacitor 8](https://capacitorjs.com)
around the existing `frontend/` React app (the same SPA that ships to the web and
to the Tauri desktop app), plus native plugins for what a web view cannot do.

## Layout

- `capacitor.config.ts`: app id `xyz.tinycloud.home`, name `TinyCloud One`, `webDir`
  `../frontend/dist`. `EXO_DEV_SERVER_URL` switches it to live reload.
- `android/`: Gradle project, applicationId `xyz.tinycloud.home` (the Play
  package) with Kotlin/Java namespace `xyz.tinycloud.exo`. App-local plugin code
  lives in `app/src/main/java/xyz/tinycloud/exo/`.
- `ios/`: Xcode project (Swift Package Manager). App-local plugin code lives in
  `App/App/`, registered by `ExoBridgeViewController`.
- `assets/`, `scripts/brand-assets.py`: the brand mark and the generator for
  every app icon and splash image (see Branding).

## Voice notes

Record on the phone, save to the user's TinyCloud space, play back from it.

- Native plugin `VoiceNotes`: `VoiceNotesPlugin.java` / `VoiceRecorder.java` /
  `VoiceNoteService.java` on Android, `VoiceNotesPlugin.swift` on iOS. The JS
  contract is `frontend/src/lib/voiceNotes/nativeVoiceNotes.ts`.
- Audio: AAC in MPEG-4 (`.m4a`), 44.1 kHz mono, 64 kbps.
- Mic state comes from the OS. `silenced` means the OS is feeding the app
  silence: a call or another app took the mic, or the privacy toggle is off.
  Android reports this with the recorder's `AudioRecordingCallback`
  (`isClientSilenced`), iOS with audio-session interruptions and input mute.
  `no_signal` means the app is live but the input level is zero. Both are
  recorded in the note's metadata (`capture.silenced_ms`,
  `silenced_events`, `no_signal_ms`).
- Background: Android holds a `microphone` foreground service with a
  notification. iOS uses the `audio` background mode. Both OSes show their own
  mic indicator, and the app cannot hide it.
- Storage (`frontend/src/lib/voiceNotes/voiceNoteStore.ts`): one
  `connector_meeting` row with source `exo-voice-note`, plus the audio in KV at
  `{APP_ID}/connectors/exo-voice-note/audio/{id}`. That is inside the existing
  `connectors/` grant, so no manifest change is needed. Notes show up in
  Library.
- UI: the Voice notes card on Capture (the app's landing), and the one-tap bar
  from the Chat header's microphone. Both render only inside the native app.

### Transcription (private cloud)

Voice notes use the shared Private job flow
(`frontend/src/lib/voiceNotes/voiceNoteTranscription.ts`):

- **Offered only when** all of these hold:
  - this build has a PTX upload origin (`VITE_EXO_PTX_UPLOAD_ORIGIN`, a bare
    https origin required for production builds);
  - the device can upload: iOS, or Android 8.0+ (API 26; the plugin's
    `status()` reports `androidSdkInt`). Below API 26, Capacitor's native HTTP
    sends an empty file body;
  - the backend answers `GET /api/transcriber/private-cloud/capabilities`
    with 200 (a 404 is a retryable service failure).

  An unavailable service shows a retryable check failure. The user confirms
  "Use private cloud" once (kept per account DID). New notes are transcribed
  after they are saved, and older notes get a Transcribe button. "Turn off"
  drops waiting notes, stops the running one before its upload, and cancels
  jobs still waiting for an upload. A note already uploaded finishes.
- **Audio and upload:** create at the backend (bearer, `Idempotency-Key`), then
  upload from the local recording file to `<PTX origin>/uploads/trn_…` with the
  job capability. The native uploader streams the file; the backend never sees
  its audio bytes. PTX capabilities determine the accepted content types.
- **Which client owns a job:** a voice note's job is created with
  `channel_mode: "mixed"` and `channel_labels: ["Exo voice note"]`, and the
  older desktop jobs used `separate` / `["Speaker 1", "Speaker 2"]`. PTX echoes
  both on every job. Voice notes re-join only the jobs they remember.
- **Result:** polled through the backend, then saved onto the note.
  - Sentences go into the note's transcript key: one speaker, "You", merged
    into turns of at most 60 s.
  - The row metadata records `transcription_engine`, `transcript_provider`,
    `inference_provider`, `model`, `language`, `transcript_text` and
    `transcription_outcome`.
  - The job is forgotten, then deleted at PTX (a failed delete is left to
    PTX's 24 h schedule; it never causes a second upload). Only a terminal
    outcome (`transcribed` / `no_speech`) stops transcription; `pending`,
    `failed` and `skipped` can still be transcribed by the user's action.
  - A job in flight is remembered per note and account (localStorage), so a
    relaunch or Retry re-joins it. A job that can no longer be used is
    cancelled, so it doesn't hold the account's one active slot.
- **Chat:** `exo-voice-note` is in the meeting chat corpus
  (`SUPPORTED_MEETING_SOURCES`). A committed `voice_note_transcript` outcome is
  authoritative: only `transcribed` is admitted. Without a commit, the shared
  legacy winner ordering chooses among canonical and duplicate rows first; the
  winner is admitted only when it is `transcribed` or carries legacy transcript
  text. A winning `no_speech` row blocks an older transcript duplicate.

## Health (spike, off by default)

A HealthKit / Health Connect prototype (TC-525): a native `Health` plugin
(`app/src/main/java/xyz/tinycloud/exo/health/`, `App/App/HealthPlugin.swift`), the JS contract
`frontend/src/lib/health/nativeHealth.ts`, and a development-only card in Connectors that
shows only in builds with `VITE_EXO_HEALTH_SPIKE=true`. Only Android debug builds declare health
permissions (`app/src/debug/AndroidManifest.xml`), and only the iOS Debug configuration compiles the
plugin and carries the HealthKit entitlements (`App/App.entitlements`). Release builds of both apps
declare and ask for nothing. Findings, store requirements and the recommendation:
[`docs/health-spike.md`](docs/health-spike.md).

## Location (spike, debug builds only)

TC-524 prototype: a native `Location` plugin (Android `location/`, iOS `LocationRecorder.swift` /
`LocationPlugin.swift`) that records samples and OS-reported state into an on-device queue, drained into the
user's space by `frontend/src/lib/location/`. Off by default and absent from release builds: the Android
permissions and foreground service are in the **debug** manifest only, the iOS code is `#if DEBUG` with its
Info.plist keys added to Debug builds by `App/debug-spikes-info-plist.sh`, and the developer card in Connectors
→ Sources needs `VITE_EXO_LOCATION_SPIKE=true`. Release checks (`verify-android-release.sh`, `ios-build.yml`)
refuse any location permission, key or code. Findings, store requirements and the recommendation:
[`docs/location-spike.md`](docs/location-spike.md).

## Native replica store (off by default)

TC-2862: a native `TinyCloudReplicaStore` plugin (iOS `Packages/ReplicaStore` + `App/App/ReplicaStorePlugin.swift`,
Android `replica/`) keeps the device's local copy of TinyCloud data outside the WebView: one SQLCipher file (raw
256-bit key, HMAC on, `temp_store=MEMORY`) and one 256-bit secret per account (iOS Keychain
`AfterFirstUnlockThisDeviceOnly`, not synchronizable; Android wrapped by a non-exportable Keystore key, StrongBox
where available, no user authentication), rows also sealed with AES-256-GCM under HMAC-opaque keys, files excluded
from backup (iOS Application Support, Android `noBackupFilesDir`). The JS contract is
`frontend/src/lib/replication/nativeReplicaStore.ts`. Nothing reads
or writes it until the SDK can (`VITE_EXO_NATIVE_REPLICA=true`); sign-out always wipes it. Debug smoke: launch with
`EXO_REPLICA_SMOKE=write`, then `read` (after a restart), then `wipe`, and read the `EXO_REPLICA_SMOKE {json}` line.
The iOS Keychain needs a signed build: an unsigned (`CODE_SIGNING_ALLOWED=NO`) simulator build rejects with
`IO` (`-34018`); sign ad hoc (`CODE_SIGN_IDENTITY=-`) as the HealthKit spike step in `mobile.yml` does.

## Google connectors (OAuth)

Google refuses OAuth inside an embedded WebView (`disallowed_useragent`), and
the web flow's popup + `postMessage` does not exist in a Capacitor WebView. In
the app, "Continue with Google" runs the same authorization-code + PKCE flow in
the system browser instead (`@capacitor/browser`: Custom Tabs on Android,
SFSafariViewController on iOS):

1. The app mints `state = native.<nonce>` and a PKCE verifier (kept in memory),
   and opens `<backend>/api/connectors/google/oauth/start` (or the autojoin
   authorization URL) in the system browser.
2. Google redirects to the backend's registered `/callback`, unchanged. For a
   `native.` state only, the callback 302s to the fixed deep link
   `xyz.tinycloud.exo://oauth/google?code=…&state=…` instead of rendering the
   web postMessage page. An unknown state tag is refused.
3. `@capacitor/app` delivers the link as `appUrlOpen`. The app accepts only that
   exact link with its own `state`, dismisses the browser, and runs the usual
   authenticated exchange (`frontend/src/lib/connectors/googleOAuthNative.ts`).

The scheme is registered by an intent-filter on `MainActivity` (Android,
`singleTask`) and `CFBundleURLTypes` (iOS). It is a private-use scheme because
App Links / Universal Links need `assetlinks.json` / AASA published for the
app's signing identity, which does not exist yet.

**This flow is OFF until that exists.** Any app can claim a private-use scheme,
and `/exchange` accepts any signed-in session. So an app that starts its *own*
flow, gets a victim to consent on Google's real screen and captures the return
can redeem the code into its own account (RFC 8252 §8.6). PKCE only protects
flows TinyCloud One started. Two switches, both off by default:

- backend `GOOGLE_OAUTH_NATIVE_RETURN=true`: accept `native.` states at `/start`
  and `/autojoin/begin`, and let `/callback` redirect them to the deep link.
  While it's off, `/callback` never sends a code to the app.
- app build `VITE_EXO_NATIVE_GOOGLE_OAUTH=true`: offer the flow in the app. While
  it's off, "Continue with Google" in the app explains that Google isn't
  available in the app yet and that a connection made on the web works here too.

Turn both on only once the return is a verified https link. That changes the
backend's `NATIVE_OAUTH_RETURN_URL`, the Android intent-filter (with
`autoVerify`) and the iOS associated domain. It needs the release signing
certificate (TC-519) and the Apple Team ID (TC-518).

OpenKey's own "Continue with Google" inside its sign-in widget is OpenKey's
flow, not this one; OpenKey sign-in inside the app is tracked in TC-520.

## OpenKey peer voiceprints (internal beta)

Connecting Peer Voiceprints is separate from app sign-in and Google connectors.
The app opens OpenKey in the system browser with a public PKCE client and
`openid offline_access`. Register `xyz.tinycloud.exo://oauth/voiceprints` as
the exact mobile redirect, not the sign-in plugin's `//openkey/callback`.
Android routes this path to `MainActivity`; iOS registers the existing
`xyz.tinycloud.exo` scheme and forwards URLs through `SceneDelegateProxy`.
The app accepts a code only for that exact destination and the pending state.
The verifier and tokens stay in memory. A cancelled or timed-out attempt (three
minutes), or restarting the app, requires a new connection.

## Develop (Android, on Linux)

Prereqs: JDK 21 and the Android SDK (platform 36, build-tools 36, emulator,
`system-images;android-36;google_apis;x86_64`). KVM access is needed for a fast
emulator.

```sh
bun install && bun run build:packages
# Once per fresh checkout: `cap sync` needs frontend/dist/index.html even when the shell loads a dev server.
bun run build:frontend
# Frontend dev server against production services:
bun run --cwd frontend dev -- --mode production --port 5391 --strictPort
# Build and install a live-reload shell; the WebView loads http://localhost:5186:
cd mobile && EXO_DEV_SERVER_URL=http://localhost:5186 bunx cap sync android
cd android && ./gradlew assembleDebug && adb install -r app/build/outputs/apk/debug/app-debug.apk
adb reverse tcp:5186 tcp:5391   # device :5186 → host dev server
```

The WebView origin must be exactly `http://localhost:5186`, one of the
backend's allowed CORS origins. `adb reverse` lets the host server run on any
free port. Release builds use Capacitor's fixed origins, `https://localhost`
(Android) and `capacitor://localhost` (iOS), which are allowed in
`backend/src/cors-origins.ts`.

Debug the WebView over CDP:
`adb forward tcp:9333 localabstract:$(adb shell cat /proc/net/unix | grep -o 'webview_devtools_remote_[0-9]*' | head -1)`.
Then connect a DevTools client to `http://127.0.0.1:9333`.

### Emulator smoke harness

`mobile/scripts/android-dev/` runs the app on a headless emulator with a working microphone, drives
the WebView over DevTools, and has an end-to-end voice-note smoke test (`smoke-voice-note.sh`). See
its README for setup and gotchas: the `-no-window` mic trap, OpenKey email-code sign-in, and the
Android `_` CNAME DNS issue (fixed in production, TC-513).

## Stable releases (TestFlight and Play internal testing)

Every stable release ships mobile with desktop and web. When the Release stable
PR merges and `@tinychat/frontend` gets a new stable tag
`@tinychat/frontend@X.Y.Z`, `.github/workflows/release.yml` dispatches, from
`main`:

- `ios-testflight.yml` with `mode=upload` and `tag=@tinychat/frontend@X.Y.Z`:
  the iOS build of that tag's commit, uploaded to **TestFlight**;
- `mobile-release-android.yml` with `tag=@tinychat/frontend@X.Y.Z`: the Android
  build of that tag's commit, released to Play's **internal testing** track.

Both stop at TestFlight and Play internal testing. Nothing is promoted to the
public App Store or to Play production automatically; promote a build in App
Store Connect or Play Console. Beta releases and backend-only stable releases
dispatch neither workflow.

`scripts/release/mobile-release-target.sh` pins each run to the tag's commit:
the `plan` job resolves it (the tag must point at a commit of `main` whose
`frontend/package.json` is `@tinychat/frontend` at the tag's version), the build
job checks that commit out, and the signing job checks it again before any
secret, together with the version the build reports.

Manual dispatch works the same way; `-f tag=...` is optional. Without it, the
run builds the dispatched commit of `main`:

```sh
gh workflow run ios-testflight.yml --ref main -f tag=@tinychat/frontend@X.Y.Z          # retry one release on TestFlight
gh workflow run mobile-release-android.yml --ref main -f tag=@tinychat/frontend@X.Y.Z  # retry one release on Play internal testing
gh workflow run ios-testflight.yml --ref main -f tag=@tinychat/frontend@X.Y.Z-beta.N   # a beta build (betas are manual)
gh workflow run mobile-release-android.yml --ref main                                  # main's tip
```

## Android release

A release build bundles the production web app and is signed with the Play
upload key. It never loads a dev server.

- **Web app.** `bun run build:frontend` is a production `vite build`
  (`frontend/.env.production`), and `cap sync android` copies `frontend/dist` into
  the app. Without `EXO_DEV_SERVER_URL`, `capacitor.config.json` has no
  `server.url`, so the WebView origin is `https://localhost`. The backend
  allows that origin.
- **Gate.** `app/build.gradle` runs `verifyExoRelease` before every release
  task (`assembleRelease`, `bundleRelease`). It fails the build if the web app
  is not bundled or `capacitor.config.json` has a `server.url`, and it fails an
  unsigned build unless `EXO_UNSIGNED_RELEASE=true` is set. AGP would otherwise
  produce an unsigned "release" without complaint. Debug builds need none of
  this.
- **Signing outside Gradle.** CI builds the release unsigned with
  `EXO_UNSIGNED_RELEASE=true` and signs it in a separate job with
  `scripts/release/android-signing.sh`: `apksigner` (after `zipalign`) for the
  APK, `jarsigner` for the AAB. The key never reaches Gradle, its plugins or
  bun. `EXO_UNSIGNED_RELEASE` is refused together with any signing input, and
  an unsigned release is useless on its own: Android won't install it and
  Play rejects it.
- **Signing in Gradle** (local builds only, optional). Set all four as Gradle
  properties or environment variables of the same name:
  `ANDROID_KEYSTORE_FILE` (path to the upload `.jks`),
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. The
  release `signingConfig` is applied only when all four are set.
- **Gradle wrapper.** `gradle-wrapper.properties` pins the distribution's
  SHA-256 (`distributionSha256Sum`; update it with `distributionUrl` from
  [gradle.org/release-checksums](https://gradle.org/release-checksums/)). CI
  validates `gradle-wrapper.jar` (`gradle/actions/wrapper-validation`) before
  running it, and runs Gradle with `--no-daemon`.
- **Versions.** `versionName` comes from `frontend/package.json`. Web, desktop
  and mobile share one product version, e.g. `0.2.0-beta.2`. `versionCode` is
  `EXO_VERSION_CODE`, which defaults to 1 locally. CI sets it to the release
  workflow's run number. Play needs a strictly greater code for every upload. A
  beta version often stays the same across many merges, so the code can't be
  derived from the version alone. The run number grows on every run. If mobile
  later becomes a Changesets release unit, desktop's `XYYZZSSS` build number
  (e.g. `200003` for `0.2.0-beta.3`) keeps codes increasing, as long as the run
  number is still below it at the switch.
- **R8 is off** (`minifyEnabled false`). Capacitor ships keep rules for its
  plugins, but no minified build of the app-local VoiceNotes plugin and the
  WebView bridge has been run on a device yet. Turn it on only after one has.

Build one locally the way CI does. Use a throwaway key from `/tmp` to try the
pipeline:

```sh
bun install && bun run build:packages && bun run build:frontend
cd mobile && bunx cap sync android && cd android
EXO_UNSIGNED_RELEASE=true EXO_VERSION_CODE=1 ./gradlew --no-daemon bundleRelease assembleRelease
export ANDROID_KEYSTORE_FILE=/abs/path/upload.jks ANDROID_KEY_ALIAS=exo-upload
read -rs ANDROID_KEYSTORE_PASSWORD && export ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_PASSWORD="$ANDROID_KEYSTORE_PASSWORD"
cert="$(keytool -list -v -keystore "$ANDROID_KEYSTORE_FILE" -storepass:env ANDROID_KEYSTORE_PASSWORD -alias "$ANDROID_KEY_ALIAS" | sed -n 's/^[[:space:]]*SHA256: //p')"
out=app/build/outputs
../../scripts/release/android-signing.sh sign $out/apk/release/app-release-unsigned.apk \
  $out/bundle/release/app-release.aab /tmp/exo-signed "$cert"
# APK signer, version, icon, not debuggable, bundled web app without server.url, AAB signer:
../../scripts/release/verify-android-release.sh /tmp/exo-signed/app-release.apk /tmp/exo-signed/app-release.aab \
  "$(node -p 'require("../../frontend/package.json").version')" 1 "$cert"
```

### CI: `Mobile release (Android)`

`.github/workflows/mobile-release-android.yml` builds the signed AAB (for Play)
and APK (for sideloading):

```sh
gh workflow run mobile-release-android.yml --ref main                                  # the dispatched commit of main
gh workflow run mobile-release-android.yml --ref main -f tag=@tinychat/frontend@X.Y.Z  # that release tag's commit
```

Every stable release dispatches it with the new `@tinychat/frontend` tag
([Stable releases](#stable-releases-testflight-and-play-internal-testing)).

The upload key is never on a runner that runs project or third-party build
code:

| Job | Environment | Runs | Holds |
|---|---|---|---|
| `plan` (releases only) | `android-release` | `mobile-release-target.sh resolve`, `android-signing.sh check` from the workflow commit; no build | the secrets, only to check they are set |
| `build` | none | the target commit: bun install, Vite, `cap sync`, Gradle (`EXO_UNSIGNED_RELEASE=true`) | nothing secret |
| `sign` | `android-release` (releases) | only `scripts/release` checked out at the workflow commit: `mobile-release-target.sh verify`, `android-signing.sh sign`, `verify-android-release.sh` | the upload key, for one step |

- It runs only from `main`, in the `android-release` environment, which is the
  only place the upload key lives. It refuses any other ref, and the `plan` job
  fails before anything is built if a secret or the certificate variable is
  missing. Every secret and variable reference is gated on
  `workflow_dispatch`. There is no unsigned fallback.
- `android-signing.sh` refuses a keystore whose certificate is not
  `ANDROID_UPLOAD_CERT_SHA256` before signing anything. The variable is pinned
  on its own, so a swapped keystore secret cannot sign. Passwords reach
  `apksigner` and `jarsigner` through the environment
  (`--ks-pass env:`, `-storepass:env`), never the command line.
- `scripts/release/verify-android-release.sh` checks the result against the
  same variable before any upload. Both files must be signed with that
  certificate (never the debug key). The APK must be `xyz.tinycloud.home` at the
  expected versionName/versionCode, not debuggable, with an icon. Both must
  bundle the web app without `server.url`.
- The artifact is `exo-android-<versionName>-<versionCode>`, containing
  `Exo-<versionName>-<versionCode>.aab`, the matching `.apk` and
  `SHA256SUMS.txt`. A re-run keeps its run number, and with it the versionCode.
  Dispatch a new run when you need a new upload.
- PRs that touch the Android project or this workflow run a **rehearsal**: the
  same `build` and `sign` jobs (no `plan`), signed in the `sign` job with a
  throwaway key generated there and verified against its certificate. No
  environment and no secret; only the unsigned build passes between the jobs,
  and nothing signed is uploaded.
- Releases (not rehearsals) end by uploading the verified `.aab` to Play's **internal testing**
  track (pinned `r0adkll/upload-google-play`, status `completed`), so internal
  testers get every dispatched build. The `PLAY_SERVICE_ACCOUNT_JSON` service
  account can release to testing tracks of this app only, never production;
  promote a build in Play Console.

Environment `android-release`:

| Name | Kind | Value |
|---|---|---|
| `ANDROID_KEYSTORE_B64` | secret | `base64 < exo-upload.jks \| tr -d '\n'` |
| `ANDROID_KEYSTORE_PASSWORD` | secret | the keystore password |
| `ANDROID_KEY_ALIAS` | secret | the key alias, e.g. `exo-upload` |
| `ANDROID_KEY_PASSWORD` | secret | the key password; for a PKCS12 keystore (keytool's default) it equals the keystore password |
| `ANDROID_UPLOAD_CERT_SHA256` | variable | the upload certificate's SHA-256 (64 hex digits; colons are fine). Public: Play Console shows it under App integrity |
| `PLAY_SERVICE_ACCOUNT_JSON` | secret | the JSON key of the `play-publisher` service account, invited in Play Console → Users and permissions with release-to-testing-tracks permissions for TinyCloud One only. `gh secret set PLAY_SERVICE_ACCOUNT_JSON --env android-release --repo $repo < key.json` |

### Sideloaded APK vs Play installs

The artifact's `.apk` is signed with the **upload key**. Play re-signs what it
delivers with the **app signing key** (Play App Signing), a different
certificate. Android installs an update only over an app signed with the same
certificate, so the two can't update each other: a phone with the sideloaded
APK can't take the Play version (or the reverse) without uninstalling first,
which deletes TinyCloud One's local data (sign-in, pending voice notes).

- Until the Play app exists, the artifact's APK is for internal testers only.
  Tell them to uninstall it before installing from Play.
- Once Play has the release, sideload Play's own build instead: Play Console →
  TinyCloud One → App bundle explorer → the release → Downloads → **Signed, universal
  APK**. It is signed with the app signing key, so it and Play installs update
  each other.

### One-time setup (Sam / repo admin)

1. **Environment**, deployable from `main` only, with no reviewers (the same as
   `desktop-release`):

   ```sh
   repo=TinyCloudLabs/tinychat
   gh api -X PUT repos/$repo/environments/android-release \
     -F 'deployment_branch_policy[protected_branches]=false' \
     -F 'deployment_branch_policy[custom_branch_policies]=true'
   gh api -X POST repos/$repo/environments/android-release/deployment-branch-policies \
     -f name=main -f type=branch
   ```

2. **Upload key.** Create it once, on your own machine, outside any repo.
   keytool prompts for the password:

   ```sh
   keytool -genkeypair -v -keystore exo-upload.jks -storetype PKCS12 -alias exo-upload \
     -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Exo upload key, O=TinyCloud Labs"
   ```

   Keep the `.jks` and its password in the team password manager. Never commit
   it: `*.jks` and `*.keystore` are gitignored. With **Play App Signing** (the
   default for new apps), Google holds the app signing key, and this key only
   authenticates uploads. If it leaks or is lost, Play Console can reset it, so
   it can be replaced. The app signing key never can.

3. **Pin the certificate.** The variable is public (it is in every signed
   file), so it is not a secret. keytool prompts for the password:

   ```sh
   gh variable set ANDROID_UPLOAD_CERT_SHA256 --env android-release --repo $repo --body \
     "$(keytool -list -v -keystore exo-upload.jks -alias exo-upload | sed -n 's/^[[:space:]]*SHA256: //p')"
   ```

   After a Play upload-key reset, set it again for the new key, or every run
   refuses to sign.

4. **Secrets.** Store them as environment secrets, never repository secrets
   (any branch's workflow can read those), and never paste them into a chat.
   From your own machine, `gh` prompts with hidden input:

   ```sh
   base64 < exo-upload.jks | tr -d '\n' | gh secret set ANDROID_KEYSTORE_B64 --env android-release --repo $repo
   gh secret set ANDROID_KEYSTORE_PASSWORD --env android-release --repo $repo
   gh secret set ANDROID_KEY_PASSWORD --env android-release --repo $repo
   gh secret set ANDROID_KEY_ALIAS --env android-release --repo $repo --body exo-upload
   ```

   If an agent on the dev host does it instead, use **Secret Bridge** so the agent
   never sees a value. The agent runs
   `secret-bridge request ANDROID_KEYSTORE_PASSWORD --reason "Exo Android upload key"`,
   you type the value into the Paseo input card, and the agent delivers it with
   `secret-bridge pipe ANDROID_KEYSTORE_PASSWORD -- gh secret set ANDROID_KEYSTORE_PASSWORD --env android-release --repo TinyCloudLabs/tinychat`.
   Repeat for each secret. Bridge the keystore as its base64 text.

5. Run `gh workflow run mobile-release-android.yml --ref main` and download the
   artifact.

### Play Console checklist (internal testing)

- [ ] Google Play developer account (organization; D-U-N-S number needed) and
  the app: name **TinyCloud One**, package `xyz.tinycloud.home` (permanent once uploaded),
  app, free.
- [ ] Play App Signing: accept Google-managed signing on the first upload. The
  CI artifact's `.aab` is signed with the upload key above. Record Play's
  app-signing certificate SHA-256 (App integrity) for later Digital Asset Links
  (passkeys, app links).
- [ ] **Internal testing** track: create a release, upload the first `.aab` by
  hand (the Play API cannot create an app's first release), add a tester list
  (emails or a Google Group), share the opt-in link.
- [ ] **Privacy policy URL.** Required for an app that records audio:
  `https://tinycloud.xyz/privacy` (TC-2873). The app links it from Settings → Account and
  How it works → Your data.
- [ ] **Data safety.** Answer for the whole app, web view included:
  - Audio, voice or sound recordings: collected, not shared, for app
    functionality. Recording starts only when the user taps Record, and the
    note is stored in the user's own TinyCloud space (KV and SQL in their
    space on the TinyCloud node, written by the app through the TinyCloud
    SDK, not by the TinyCloud One backend). Encrypted in transit (HTTPS).
  - Also declare the account data used for OpenKey sign-in (email) and the
    chat/meeting content the app stores in the user's space. Check current
    behavior before answering, including what can be deleted and how.
- [ ] **Foreground service permissions** (App content). Declare
  `FOREGROUND_SERVICE_MICROPHONE`: the `microphone` foreground service
  (`VoiceNoteService`) keeps a recording the user started running while the
  screen is off or the app is in the background, with an ongoing notification.
  Play asks for a short video of that flow.
- [ ] **`RECORD_AUDIO` justification.** It has no Play declaration form;
  Data safety and the store listing cover it. Use: "Records voice notes only
  after the user taps Record; the system mic indicator and TinyCloud One's notification
  are shown while recording." The OS permission prompt comes from the
  VoiceNotes plugin on first record.
- [ ] **`POST_NOTIFICATIONS`** (Android 13+) is declared for the recording
  notification, but the app does not request it at runtime yet, so on 13+
  that notification stays hidden until the user allows it in Settings. Request
  it before recording, or say so in the review notes.
- [ ] Content rating questionnaire, target audience (not children), ads (none),
  app access instructions for review: email + code sign-in with a test inbox.
- [ ] Store listing: `mobile/assets/play-store-icon.png` (512 px, 32-bit PNG), a 1024x500
  feature graphic and phone screenshots (neither exists yet).
- [ ] **TC-513 first.** Real phones cannot resolve `api.openkey.so`,
  `api.tinycloud.chat` and `tee.node.tinycloud.xyz` (see the known issue
  above), so sign-in, sync and voice-note upload fail outside the emulator
  harness. Do not invite testers before the DNS fix ships.

## Branding

`python3 mobile/scripts/brand-assets.py` (needs Pillow) generates every icon
and splash from one source, `mobile/assets/tinycloud-mark.png`, placed on the
TinyCloud brand blue `#4473B9`:

- Android adaptive icon foreground (`mipmap-*/ic_launcher_foreground.png`,
  wired by `mipmap-anydpi-v26/ic_launcher*.xml` with
  `@color/ic_launcher_background`), legacy and round icons, and the pre-12
  `splash.png`s. Android 12+ draws its system splash from `styles.xml`
  (`windowSplashScreenBackground` and `windowSplashScreenAnimatedIcon`).
- iOS `AppIcon.appiconset/AppIcon-512@2x.png` (1024 px, opaque) and the
  `Splash.imageset` images used by `LaunchScreen.storyboard`.
- The 512 px Play listing icon.
- The web app's (PWA) manifest icons, `any` and `maskable` at 192 and 512 px,
  and its 180 px `apple-touch-icon`, in `frontend/public/icons/`.

**TinyCloud One has no designed mark yet.** The source is the TinyCloud cloud mark
(`logo/tinycloud-icon.png` in TinyCloudLabs/docs; the desktop icons are
still placeholders). For a real TinyCloud One icon, replace `tinycloud-mark.png` with
the designed mark (transparent background, about 3:2) and rerun the script.
Raster sources up to roughly 500 px wide, like this one, are slightly soft at
the iOS 1024 px size. A vector or 2048 px export avoids that.

## iOS

Building requires Xcode. GitHub Actions runs the simulator checks on
`macos-26` with Xcode 26.6 and builds and signs TestFlight releases on
`xcode-27`.

- App-local plugins register in `ExoBridgeViewController.capacitorDidLoad`.
  `SceneDelegate` makes that class the window's root. Capacitor 8's template
  builds the window in code with a plain `CAPBridgeViewController`, which
  silently skipped the registration until the smoke test caught it.
- **Simulator smoke test** (`Mobile (TinyCloud One)` → *iOS (simulator build and smoke
  test)*): a Debug build for the simulator, then
  `mobile/scripts/ios-simulator-smoke.sh`. It boots the newest iPhone
  simulator, installs the app, grants the microphone and launches it. The job
  fails unless the Debug-only probe in `ExoBridgeViewController` logs, after the
  bundled app page has committed and React has mounted,
  `EXO_SMOKE {…}` reporting:
  - the bundled web app at `capacitor://localhost`, platform `ios`, and React
    mounted;
  - `VoiceNotes` registered, visible to JS, and answering `status()` over the
    bridge.

  The app must also still be running 10 s later, with no crash report. The
  `exo-ios-smoke-<sha>` artifact has `screenshot.png`, a sanitized `console.log`,
  allowlisted `unified.log` and `app-unified-stream.log` (started before launch),
  `launch-timeline.log` (request, verified PID observation, and start-time source),
  `liveness.log` (roughly 2-second actual observations through the original
  120-second deadline), `stage-timings.log` (fixed stage names, UTC wall epochs
  and elapsed durations), `clock-diagnostic.log` (an independent bare-clock
  scheduling sample), and `summary.md`.
  The timeline records a simulator PID only when `simctl launch` reports one
  and its identity-checked publication finishes before the probe deadline;
  otherwise it says `simctl launch pid not reported`. The separate launchctl
  PID has the same completed-publication deadline. A staged PID record is not
  accepted until its completion marker records the actual publication epoch;
  both publishers retain the earliest source even if kernel telemetry changes.
  PID parsing runs independently of the liveness sampler. Before the earliest
  verified in-window PID publication, gaps over five seconds are fixed
  `pre-PID observation gap` diagnostics. At publication, the watcher binds the
  PID to its process start time: Darwin kernel `kinfo_proc.p_starttime` seconds
  plus microseconds when available, otherwise labelled coarse `ps lstart`
  with `etime` present. The selected source is recorded per run; missing start
  time at publication or observation fails, and a later source cannot reset
  the pair. The accepted coarse fallback cannot distinguish same-PID reuse
  within one second.
  Every genuine alive observation, including the terminal check at the
  deadline, must retain that PID/start-time pair. An exit, pair change,
  missing in-window alive proof or post-publication gap above 30 seconds fails
  smoke. Gaps above five seconds remain truthful diagnostic entries, not a
  failure by themselves; pending records do not replace actual alive proof.
  This establishes process identity **at observations**, not responsiveness
  between them. The mounted app-page probe must separately arrive within the
  original deadline to prove app responsiveness. Stage and bare-clock rows
  contain only fixed labels, wall start/end epochs and durations, never app
  content.
  If a crash report is detected, `crash-reports.txt` contains only the report
  count; raw diagnostic reports are not copied into the artifact.
  The completion marker is written to a temporary file and renamed, so readers
  never see a partial one. SIGINT or SIGTERM terminates the app, the launcher
  and every background job (with its child processes), releases the publication
  lock and removes the private logs. The kernel start time is read from
  `sysctl -b kern.proc.pid.<pid>` as an 8-byte `tv_sec` plus a 32-bit `tv_usec`
  (the 4 bytes after it are padding); when that call is unavailable the run
  records `ps-lstart-etime-coarse`, as the macOS CI run does.
  The script's own cases run against fake `xcrun`, `ps` and `sysctl` binaries on
  Linux (`Mobile (TinyCloud One)` → *iOS smoke script tests (fakes)*):
  `node --test mobile/scripts/ios-simulator-smoke.test.mjs`. Run it locally the
  same way. `SMOKE_GAP_FAIL_S` (default 30) overrides the hard
  post-publication gap limit so the tests can exercise it quickly.
  To run the smoke against a local build:
  `mobile/scripts/ios-simulator-smoke.sh run <path/to/App.app> /tmp/exo-smoke`.
- **Frame guard** (`Mobile (TinyCloud One)` → *iOS (Release simulator frame guard)*,
  TC-3677): the build One ships (Release, the production frontend with
  `VITE_ONE_APPS` and `VITE_ONE_NAV` on) for the simulator, plus a probe
  (`App/FrameProbe.swift`) compiled only with the CI-only `EXO_FRAME_PROBE`
  condition. Once the app has mounted, the probe adds three frames: a
  cross-origin srcdoc frame with One's sandbox, a srcdoc frame with no sandbox
  and One's real Explorer frame (`https://explorer.tinycloud.xyz/?embed=one`,
  One's sandbox) when it loads. Each frame posts a plugin call straight to
  `window.webkit.messageHandlers.bridge`, then calls `window.open` and clicks a
  `target=_blank` and a `target=_top` link. `mobile/scripts/ios-frame-probe.sh`
  fails unless the probe's `EXO_FRAME_PROBE {…}` line shows no framed bridge
  message reaching Capacitor, no answer to a frame, every `window.open` and
  `target=_blank` URL (and the unsandboxed frame's `target=_top` URL; One's
  sandbox blocks the others) handed to the system browser (the probe holds
  `UIApplication.open` until the end, then lets the system open one) and One's
  main frame on the same page throughout. Explorer
  needs the network: when it does not load, the job warns and checks the local
  frames. The `exo-ios-frame-probe-<sha>` artifact has `one.png`, `outside.png`,
  `probe.json`, `handoff.json` and `summary.md`. The script's tests run on Linux:
  `node --test mobile/scripts/ios-frame-probe.test.mjs`.
- **Release dry run** (`Mobile (TinyCloud One)` → *iOS release*): the TestFlight build
  (`.github/workflows/ios-build.yml`) without signing. Its archive job produces
  a Release archive of the production frontend and checks:
  - versions and the bundle id;
  - that the app and widget were built with the iOS 27 SDK or later;
  - `PrivacyInfo.xcprivacy`, the microphone string and the `audio` background
    mode;
  - that `capacitor.config.json` has no dev-server `server.url`;
  - that the Release binary does not contain the smoke probe or the CI-only
    frame probe.

  Its sign job then runs as a dry run (no environment, no secrets): it checks
  out only `scripts/release`, downloads and unpacks the archive, and re-checks
  it, so the hand-off between the two jobs is proven on every iOS change.

### Privacy manifest

`App/App/PrivacyInfo.xcprivacy` covers TinyCloud One's own code: the App target and the
bundled web app. Capacitor and Cordova ship their own manifests, and neither
uses a required-reason API.

| Entry | Why |
|---|---|
| `NSPrivacyTracking` false, no tracking domains | Exo does no tracking and has no analytics SDK. |
| System boot time, reason `35F9.1` | `VoiceNotesPlugin` times recordings with `ProcessInfo.systemUptime`. Only in-app elapsed times (duration, silenced and no-signal spans) leave the device. `35F9.1` allows exactly that. |
| File timestamp, reason `C617.1` | Recovering a legacy recording reads the file's creation date (`mobile/docs/capture-format.md`). |
| Audio Data: linked, not tracking, App Functionality | Voice notes are uploaded to the user's TinyCloud space. The upload is not end-to-end encrypted, so Apple counts it as collected even though the space belongs to the user. |
| Other User Content: same | Chats, notes, meeting transcripts and voice-note metadata go to the Exo backend and the user's space. |
| Email Address: same | Sign-in with OpenKey uses email + code. |
| User ID: same | The account's DID/address that owns the space. |
| Name: same | From Sign in with Apple or Google, or entered on OpenKey; optional. |
| Purchase History: same | The plan, its renewal date and storage limits, linked to the account address. |
| Product Interaction: same | Which feature each backend request used and its credits, keyed by a one-way account hash and sent to Better Stack; AI usage per account for plan limits. |
| Performance Data: same | Backend request status and duration, keyed by the same hash. |

The App Store Connect *App Privacy* answers must say the same. Update both
whenever a feature sends new data off the device, for example crash reporting
or analytics.

### iOS release (TestFlight)

`.github/workflows/ios-testflight.yml` runs from `main` only. Every stable
release dispatches it with `mode=upload` and the new `@tinychat/frontend` tag
([Stable releases](#stable-releases-testflight-and-play-internal-testing)).
Dispatch it by hand the same way:

```sh
gh workflow run ios-testflight.yml --ref main -f mode=validate  # sign; App Store Connect validates, no upload
gh workflow run ios-testflight.yml --ref main                   # sign and upload to TestFlight
gh workflow run ios-testflight.yml --ref main -f tag=@tinychat/frontend@X.Y.Z  # upload that release tag's commit
```

If an `ios-release` secret is missing, the plan job fails within seconds and
names it. No macOS runner starts and nothing is built.

Otherwise the run is `ios-build.yml` with `sign: true`, the same two jobs CI
runs unsigned. The App Store Connect key is never on a runner that runs project
or third-party build code:

| Job | Environment | Runs | Holds |
|---|---|---|---|
| `plan` (ios-testflight.yml) | `ios-release` | `mobile-release-target.sh resolve`, `ios-signing.sh check` from the workflow commit; no build | the secrets, only to check they are set |
| `archive` | none | the target commit: bun install, Vite, `cap sync`, `xcodebuild archive` (unsigned, no team) | nothing secret |
| `sign` | `ios-release` | only `scripts/release` checked out at the workflow commit; `xcodebuild -exportArchive`, `ios-signing.sh verify-ipa`, `altool` | the API key and Team ID |

1. The archive job archives without signing and with no secret anywhere,
   checks the archive and hands it to the sign job (ditto-zipped, a 3-day
   artifact; it is unsigned and built from public code).
2. The sign job re-checks provenance (main's `ios-testflight.yml`, both the
   workflow commit and the archived commit on `main`, the tag pointing at the
   archived commit, `mobile-release-target.sh verify`), checks the secrets,
   unpacks the archive (its version must match the verified commit's) and
   writes the API key.
3. `xcodebuild -exportArchive -allowProvisioningUpdates` signs the app and its
   frameworks with Xcode's cloud-managed Apple Distribution certificate and an
   App Store profile, creating both on first use. The team comes from
   `ExportOptions.plist` (`teamID`); the archive has none.
4. `scripts/release/ios-signing.sh verify-ipa` requires:
   - an Apple Distribution signature from `APPLE_TEAM_ID`;
   - an App Store profile for `xyz.tinycloud.home` (and one for
     `xyz.tinycloud.home.widgets`): no devices, not an in-house
     `ProvisionsAllDevices` profile, no `get-task-allow`.
5. Only then does `upload` mode send **that** `.ipa` with
   `altool --upload-app`, after checking its SHA-256 is the one verified.
   `validate` mode instead runs `altool --validate-app` on it.

Neither the `.ipa` nor any signing log is uploaded as an artifact: the
repository is public. Signing output goes to the job log only, where GitHub
masks the secrets. The archive job's `archive.log` is an artifact (that job has
no secrets).

The archive is never signed. Automatic signing at archive time would need an
Apple Development certificate whose private key a fresh runner never has, so
every run would mint a new one until Apple's limit. It would also need a
registered device.

Versions: `CFBundleShortVersionString` is `frontend/package.json`'s product
version without the beta suffix (`0.2.0-beta.2` → `0.2.0`).
`CFBundleVersion` is the workflow run number, so every upload is a new build.

Environment `ios-release` (deployment branches: `main` only, no required
reviewer and no wait timer), secrets:

| Secret | Value |
|---|---|
| `APPLE_TEAM_ID` | the 10-character organization Team ID (`R4QVKA785H`) |
| `APPLE_API_KEY` | App Store Connect API key ID |
| `APPLE_API_ISSUER` | App Store Connect issuer ID (UUID) |
| `APPLE_API_PRIVATE_KEY` | the `AuthKey_<key id>.p8` file. It may arrive as is, collapsed onto one line (a masked single-line prompt), or base64; the workflow rewrites it as a PEM file and checks it with `openssl` |

A dispatched run goes straight through: no job waits for approval. The API key
has the Admin role, so keep the `main`-only deployment branch restriction.

#### After enrollment completes (Sam)

The iOS app ships as **TinyCloud One** under the TinyCloud, Inc. organization
team (Team ID `R4QVKA785H`), bundle ID `xyz.tinycloud.home`, the same id as the
Android package. macOS keeps `xyz.tinycloud.exo`; the `xyz.tinycloud.exo://` URL
scheme is unchanged on both phones.

1. **Team ID**: developer.apple.com → Account → Membership details. It must be
   the organization team `R4QVKA785H`, not a personal team.
2. **App IDs**: Certificates, Identifiers & Profiles → Identifiers → **+** →
   App IDs → App. Register two explicit bundle IDs:
   - description `TinyCloud One`, bundle ID `xyz.tinycloud.home` (the app);
   - description `TinyCloud One Widgets`, bundle ID
     `xyz.tinycloud.home.widgets` (the embedded `ExoWidgets` WidgetKit
     extension; the App Store export needs a profile for it too).

   Enable one capability on `xyz.tinycloud.home`: **Associated Domains**
   (`App/App.Release.entitlements`: `applinks:tinycloud.one` for share links,
   `webcredentials:openkey.so` for OpenKey passkeys, TC-520). Microphone and
   background audio come from Info.plist (`UIBackgroundModes: audio`), not
   from capabilities.

   Leave certificates and profiles alone: the export creates them.
3. **App record**: App Store Connect → Apps → **+** → New App. Platform iOS,
   name `TinyCloud One` (if the name is taken, pick another display name; the
   bundle id is what matters), primary language English, bundle ID
   `xyz.tinycloud.home`, SKU `tinycloud-home-ios`.
4. **API key**: App Store Connect → Users and Access → Integrations → App Store
   Connect API → Team Keys → **+**. Name it `GitHub TestFlight (tinychat)`
   with access **Admin**. An App Manager key is not enough: xcodebuild's cloud
   signing then fails with *Cloud signing permission error* (no access to
   cloud-managed distribution certificates). Download `AuthKey_<KEYID>.p8`; it
   can only be downloaded once. Note the Key ID and the Issuer ID shown above
   the list.
5. **Environment and secrets**: an agent creates the environment, with Sam as
   its required reviewer, then delivers each value via the Secret Bridge flow,
   so no value is printed or kept in a chat. Sam pastes each value into the
   masked prompt.

   ```sh
   # main only, and Sam must approve every job that uses it (self-review allowed: Sam dispatches the runs)
   gh api -X PUT repos/TinyCloudLabs/tinychat/environments/ios-release --input - <<EOF
   {"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true},
    "reviewers": [{"type": "User", "id": $(gh api users/samgbafa --jq .id)}], "prevent_self_review": false}
   EOF
   gh api -X POST repos/TinyCloudLabs/tinychat/environments/ios-release/deployment-branch-policies -f name=main -f type=branch
   for name in APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_PRIVATE_KEY; do
     secret-bridge request "$name" --reason "TinyCloud One TestFlight: ios-release environment secret"
   done
   # once each request is fulfilled:
   for name in APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_PRIVATE_KEY; do
     secret-bridge pipe "$name" -- gh secret set "$name" --env ios-release --repo TinyCloudLabs/tinychat
   done
   ```

6. **Run**: first `gh workflow run ios-testflight.yml --ref main -f
   mode=validate`, then without `-f mode=validate` to upload. The run summary
   names the version and build.
7. **TestFlight**: App Store Connect → TinyCloud One → TestFlight. The build appears
   after Apple processes it (usually 5 to 30 minutes). Info.plist sets
   `ITSAppUsesNonExemptEncryption` to false, the export-compliance answer given
   for builds 9 to 11, so a build does not wait on that question. Changing it is a legal call.
   Add yourself under Internal Testing, install **TestFlight** from the App
   Store on the iPhone, and install TinyCloud One from it.

#### On-device voice-note smoke test (TC-518)

Use the TestFlight build on a real iPhone. A simulator cannot check any of
this.

- [ ] Sign in (OpenKey email + code). The app opens on **Capture**, which
      shows the **Voice notes** card; it appears only when the native plugin is
      registered.
- [ ] Start a note. iOS asks for the microphone once, the orange mic indicator
      shows, and the level meter moves when you speak.
- [ ] Stop and save. The note appears in the list and in Library. Play it
      back and hear the recording.
- [ ] Start a note, then take a phone call or trigger Siri. The card shows
      `silenced` during the interruption and goes back to recording after it.
      Stop and save. The note's metadata has `capture.silenced_ms` > 0 and
      `silenced_events` ≥ 1.
- [ ] iOS 17+: mute the input from Control Center's mic mode while recording.
      The card shows `silenced`, then recording again after unmuting.
- [ ] Start a note, lock the screen for about a minute while speaking, then
      unlock, stop and save. The playback includes the locked stretch.
- [ ] Turn on airplane mode, record and stop. The save fails but the note
      stays pending. Turn airplane mode off and reopen the app; the note
      retries and saves.

## Sign-in on mobile

On iOS and Android, native OpenKey sign-in through the system browser is the
only sign-in path — there is no embedded-widget fallback on these platforms.
Web and the Tauri desktop app still use OpenKey's embedded widget.

### Native sign-in and renewal (TC-775 E1/E2)

On iOS and Android, sign-in always runs the OpenKey native delegation flow
instead of the embedded widget. `OpenKeyNative` (from
`@openkey/sdk-capacitor`) runs PAR + PKCE in the system browser —
`ASWebAuthenticationSession` on iOS, a Custom Tab on Android — and OpenKey
returns a capability-limited TinyCloud delegation bound to an Ed25519 session
key the plugin keeps in the device secure store (Keychain / Android Keystore).
The session JWK never touches WebView localStorage. Details:
`frontend/src/lib/openkeyNative.ts`; the OpenKey protocol contract is
`docs/native-tinycloud-delegation.md` in the openkey repo.

- Config (public, not a secret): `VITE_OPENKEY_NATIVE_CLIENT_ID`, the
  registered native client id, set in `frontend/.env.production`. The redirect
  URI (`xyz.tinycloud.exo://openkey/callback`) is a constant in
  `openkeyNative.ts`. The OpenKey API issuer is derived from the same
  `VITE_OPENKEY_HOST` the web widget reads (`api.` + host + `/api/auth`, so
  `https://api.openkey.so/api/auth` for the default `https://openkey.so`); a
  malformed host fails sign-in with the "not configured in this build" error. The backend nonce for the session SIWE is address-less: `GET
  /api/auth/nonce` without `?address=` issues an unbound, single-use,
  5-minute nonce that `/verify` binds to the recovered signer.
- The delegation covers the manifest's applications-space KV, SQL and hook
  entries (not `tinycloud.space`) plus capabilities/read, the same grant as the
  web sign-in; OpenKey's Home native client ceiling matches it (TC-2720) and the
  `Native ceiling` CI job checks that. No secrets or vault. Everything that unlocks or stores
  credentials (connect, Sync now, disconnect key-delete, own AssemblyAI key,
  the background drains) is gated behind `secretsAvailable()` for native
  delegation sessions and shows "set up from Exo on the web or desktop" copy.
  Voice notes are unaffected. A widget session persisted on the device from
  before native sign-in was the only path is cleared once on next boot; it is
  not restored — the user signs in again through the native flow.
- Android: the plugin's redirect activity matches `${openkeyRedirectScheme}` /
  `${openkeyRedirectHost}` / `/callback`, set to `xyz.tinycloud.exo` / `openkey`
  in `app/build.gradle`. It does not touch the `oauth` / `/google` filter on
  MainActivity. Android backup rules exclude the plugin's device-bound
  `openkey_secure_store.xml` from cloud backup and device transfer. iOS already
  registers the `xyz.tinycloud.exo` scheme.
- `scripts/android-dev/signin-openkey-native.sh` is the emulator harness
  (Custom Tab + mailinator email OTP).
- The same SDK instance handles boot, sign-in, renewal and sign-out so queued
  revocations and unfinished exchanges are retried. Boot restores a surviving
  native session before checking the backend JWT; an expired JWT is replaced
  through delegation renewal and backend verification. Renewal runs on a timer,
  when the app returns to the foreground, and before TinyCloud KV/SQL calls.
  It installs the renewed delegation into the live TinyCloudWeb instance. A
  voice-note save delays the swap until it finishes or the old delegation has
  less than 60 seconds left; a forced swap schedules recovery of any aborted
  pending save after its save guard settles. A terminal renewal signs out
  locally, while a secure-storage error remains retryable and is shown in the
  app. A failed new sign-in leaves an existing SDK session in place. A failed
  handoff after consent revokes the new grant before showing an error. If
  secure storage fails during sign-out, the app keeps the native session for
  another attempt.
- `@openkey/sdk-capacitor` is the published `0.1.0-beta.2` npm package (beta
  dist-tag). Its `@tinycloud/web-sdk` peer is `^2.11.0 || ^3.1.0`.
