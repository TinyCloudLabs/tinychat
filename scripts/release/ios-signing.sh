#!/usr/bin/env bash
# App Store Connect helpers for signed Exo iOS builds: ios-testflight.yml's plan job (check) and ios-build.yml's sign
# job (sign: true, dispatched by ios-testflight.yml on main), which run it from the workflow commit's scripts/release
# and never run project code. Values come from the ios-release environment secrets and are never printed.
#
#   ios-signing.sh check            require APPLE_TEAM_ID, APPLE_API_KEY, APPLE_API_ISSUER, APPLE_API_PRIVATE_KEY and
#                                   their shapes; a missing one fails with its name and nothing is built
#   ios-signing.sh write-key <dir>  write APPLE_API_PRIVATE_KEY to <dir>/AuthKey_<APPLE_API_KEY>.p8 (mode 600) and print
#                                   the path. Accepts the .p8 file as is, collapsed onto one line (as a single-line
#                                   secret prompt may deliver it), or base64 of the file; fails unless openssl reads it.
#                                   desktop-signing.sh write-key (desktop notarization) runs this too
#   ios-signing.sh verify-ipa <ipa> require an App Store build signed by APPLE_TEAM_ID: valid deep signature, Apple
#                                   Distribution authority, the team's App Store profile (no devices, not an
#                                   in-house ProvisionsAllDevices profile, no get-task-allow) for xyz.tinycloud.home
#                                   and its ExoWidgets extension, each signed with exactly the entitlements the export
#                                   adds, plus the app's associated domains (ASSOCIATED_DOMAINS)
set -euo pipefail

BUNDLE_ID=xyz.tinycloud.home
# mobile/ios/App/App/App.Release.entitlements: share links (TC-3195), openkey.so passkeys (TC-520), and read-only HealthKit v1.
ASSOCIATED_DOMAINS=(applinks:tinycloud.one webcredentials:openkey.so)
SECRETS=(APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_PRIVATE_KEY)

fail() { echo "::error::$1"; exit 1; }

check() {
  local missing=() name
  for name in "${SECRETS[@]}"; do
    [ -n "${!name:-}" ] || missing+=("$name")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    fail "TestFlight is not set up yet: the ios-release environment is missing ${missing[*]}. Nothing was built or uploaded. Setup: mobile/README.md, \"iOS release\"."
  fi
  [[ $APPLE_TEAM_ID =~ ^[A-Z0-9]{10}$ ]] || fail "APPLE_TEAM_ID must be the 10-character Team ID"
  [[ $APPLE_API_KEY =~ ^[A-Z0-9]{10}$ ]] || fail "APPLE_API_KEY must be the 10-character App Store Connect key ID"
  [[ $APPLE_API_ISSUER =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] ||
    fail "APPLE_API_ISSUER must be the App Store Connect issuer ID (a UUID)"
  echo "ios-release secrets present: ${SECRETS[*]}"
}

write_key() {
  local dir=${1:?usage: ios-signing.sh write-key <dir>} raw body key
  [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_PRIVATE_KEY:-}" ] || fail "APPLE_API_KEY and APPLE_API_PRIVATE_KEY are required"
  raw=$APPLE_API_PRIVATE_KEY
  if [[ $raw != *"BEGIN PRIVATE KEY"* ]]; then
    raw=$(printf '%s' "$raw" | tr -d ' \t\r\n' | base64 --decode 2>/dev/null) ||
      fail "APPLE_API_PRIVATE_KEY is neither the AuthKey_<id>.p8 file nor base64 of it"
  fi
  # Rebuild the PEM from the base64 between the markers, whatever happened to its line breaks.
  body=${raw#*-----BEGIN PRIVATE KEY-----}
  body=${body%%-----END PRIVATE KEY-----*}
  body=$(printf '%s' "$body" | sed 's/\\n//g' | tr -d ' \t\r\n')
  mkdir -p "$dir"
  chmod 700 "$dir"
  key="$dir/AuthKey_$APPLE_API_KEY.p8"
  (
    umask 077
    { echo '-----BEGIN PRIVATE KEY-----'; printf '%s\n' "$body" | fold -w 64; echo '-----END PRIVATE KEY-----'; } >"$key"
  )
  if ! openssl pkey -in "$key" -noout >/dev/null 2>&1; then
    rm -f "$key"
    fail "APPLE_API_PRIVATE_KEY is not a readable .p8 private key (use the whole AuthKey_<id>.p8 file, BEGIN/END lines included)"
  fi
  echo "$key"
}

verify_entitlements() {
  local bundle=${1:?usage: verify_entitlements <bundle> <is_app> <actual_json>} is_app=${2:?} actual_raw=${3:?} extra expected_without_kag expected_with_kag actual
  [ -n "${APPLE_TEAM_ID:-}" ] || fail "APPLE_TEAM_ID is required"
  extra='{}'
  [ "$is_app" = true ] && extra=$(jq -nc '{"com.apple.developer.associated-domains": $ARGS.positional, "com.apple.developer.healthkit": true, "com.apple.developer.healthkit.access": []}' --args "${ASSOCIATED_DOMAINS[@]}")
  expected_without_kag=$(jq -ncS --arg team "$APPLE_TEAM_ID" --arg id "$APPLE_TEAM_ID.$bundle" --argjson extra "$extra" \
    '{"application-identifier": $id, "beta-reports-active": true, "com.apple.developer.team-identifier": $team, "get-task-allow": false} + $extra')
  expected_with_kag=$(jq -ncS --arg id "$APPLE_TEAM_ID.$bundle" --argjson base "$expected_without_kag" \
    '$base + {"keychain-access-groups": [$id]}')
  actual=$(jq -cS . <<<"$actual_raw" 2>/dev/null) || fail "$bundle's entitlements are unreadable"
  if [ "$actual" != "$expected_without_kag" ] && [ "$actual" != "$expected_with_kag" ]; then
    fail "$bundle is signed with entitlements $actual, expected either $expected_without_kag or $expected_with_kag"
  fi
  echo "$bundle: entitlements $actual"
}

verify_ipa() {
  local ipa=${1:?usage: ios-signing.sh verify-ipa <ipa>} tmp app appex details authority team profile bundle signed is_app actual
  [ -f "$ipa" ] || fail "no .ipa at $ipa"
  [ -n "${APPLE_TEAM_ID:-}" ] || fail "APPLE_TEAM_ID is required"
  tmp=$(mktemp -d)
  unzip -q "$ipa" -d "$tmp"
  app="$tmp/Payload/App.app"
  [ -d "$app" ] || fail "the .ipa has no Payload/App.app"

  codesign --verify --deep --strict --verbose=2 "$app" || fail "App.app does not pass codesign --verify --deep --strict"
  appex="$app/PlugIns/ExoWidgets.appex"
  [ -d "$appex" ] || fail "the .ipa has no ExoWidgets.appex"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$appex/Info.plist")" = "$BUNDLE_ID.widgets" ] || fail "ExoWidgets has the wrong bundle ID"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :NSExtension:NSExtensionPointIdentifier' "$appex/Info.plist")" = com.apple.widgetkit-extension ] || fail "ExoWidgets is not a WidgetKit extension"
  for signed in "$app" "$appex"; do
  codesign --verify --strict --verbose=2 "$signed" || fail "$signed does not pass codesign verification"
  details=$(codesign -dvv "$signed" 2>&1)
  authority=$(grep -m1 '^Authority=' <<<"$details" || true)
  team=$(sed -n 's/^TeamIdentifier=//p' <<<"$details")
  case "$authority" in
    *"Apple Distribution"* | *"iPhone Distribution"*) ;;
    *) fail "$signed is not signed for App Store distribution ($authority)" ;;
  esac
  [ "$team" = "$APPLE_TEAM_ID" ] || fail "$signed is signed by team '$team', expected APPLE_TEAM_ID"

  profile="$tmp/profile.plist"
  security cms -D -i "$signed/embedded.mobileprovision" >"$profile" 2>/dev/null || fail "$signed has no readable embedded.mobileprovision"
  if /usr/libexec/PlistBuddy -c 'Print :ProvisionedDevices' "$profile" >/dev/null 2>&1; then
    fail "the embedded profile lists devices, so it is not an App Store profile"
  fi
  # Enterprise (in-house) profiles list no devices either; they carry ProvisionsAllDevices instead.
  if /usr/libexec/PlistBuddy -c 'Print :ProvisionsAllDevices' "$profile" >/dev/null 2>&1; then
    fail "the embedded profile has ProvisionsAllDevices (an in-house enterprise profile), so it is not an App Store profile"
  fi
  [ "$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:get-task-allow' "$profile" 2>/dev/null || echo false)" = false ] ||
    fail "the embedded profile allows get-task-allow (a development profile)"
  bundle=$BUNDLE_ID
  [ "$signed" = "$appex" ] && bundle="$BUNDLE_ID.widgets"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$profile")" = "$APPLE_TEAM_ID.$bundle" ] ||
    fail "the embedded profile is not for $bundle in APPLE_TEAM_ID"
  echo "$bundle: $authority, TeamIdentifier matches, App Store profile '$(/usr/libexec/PlistBuddy -c 'Print :Name' "$profile")'"
  # The exact signed entitlements: what the export adds, plus the app's associated domains. Xcode's
  # -exportArchive may omit keychain-access-groups when re-signing an ad-hoc-entitled archive (iOS
  # implicitly grants $APPLE_TEAM_ID.$bundle from application-identifier), or emit [$APPLE_TEAM_ID.$bundle].
  # Either exact shape is accepted; the profile's wildcards (associated-domains *, keychain-access-groups
  # TEAM.*) and any foreign keychain group or unexpected entitlement still fail closed.
  codesign -d --entitlements - --xml "$signed" >"$tmp/signed.xcent" 2>/dev/null || fail "$bundle's entitlements are unreadable"
  actual=$(plutil -convert json -o - "$tmp/signed.xcent") || fail "$bundle's entitlements are unreadable"
  is_app=false
  [ "$signed" = "$app" ] && is_app=true
  verify_entitlements "$bundle" "$is_app" "$actual"
  done
  rm -rf "$tmp"
}

if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
  case "${1:-}" in
    check) check ;;
    write-key) write_key "${2:-}" ;;
    verify-ipa) verify_ipa "${2:-}" ;;
    *) echo "usage: ios-signing.sh check | write-key <dir> | verify-ipa <ipa>" >&2; exit 2 ;;
  esac
fi
