#!/usr/bin/env bash
# Builds exo-cohere-asr (Release, arm64) with xcodebuild, checks it, and stages
#   desktop/src-tauri/bin/exo-cohere-asr-aarch64-apple-darwin   (tauri externalBin → Contents/MacOS/exo-cohere-asr)
#   desktop/src-tauri/resources/mlx-swift_Cmlx.bundle           (tauri resources  → Contents/Resources/mlx-swift_Cmlx.bundle)
#
# xcodebuild, unlike `swift build`, compiles MLX's Metal kernels into
# mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib.
#
# desktop/src-tauri/build.rs runs this on macOS arm64 before tauri-build, so
# `cargo build`, `cargo test` and `tauri build` always bundle a current helper.
#
# Environment:
#   DERIVED    xcodebuild derived data (default: desktop/src-tauri/target/cohere-asr-derived)
#   SPM_CACHE  cloned Swift packages (default: ~/Library/Caches/org.swift.swiftpm/cohere-asr-packages,
#              inside the SwiftPM cache CI restores)
#
# Usage: build-helper.sh          build, verify and stage
#        build-helper.sh --test   run the CohereASRCore unit tests (swift test)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
tauri="$(cd "$here/../src-tauri" && pwd -P)"
DERIVED="${DERIVED:-$tauri/target/cohere-asr-derived}"
SPM_CACHE="${SPM_CACHE:-${HOME}/Library/Caches/org.swift.swiftpm/cohere-asr-packages}"
bin_dir="$tauri/bin"
resources_dir="$tauri/resources"
binary_name="exo-cohere-asr"
staged_binary="$bin_dir/$binary_name-aarch64-apple-darwin"
bundle_name="mlx-swift_Cmlx.bundle"

fail() { echo "build-helper.sh: $*" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || fail "exo-cohere-asr builds on macOS only"
[ "$(uname -m)" = arm64 ] || fail "exo-cohere-asr builds on Apple silicon only"

# A clean environment: cargo's variables (TARGET, PROFILE, DEBUG, RUSTFLAGS,
# MACOSX_DEPLOYMENT_TARGET 14.2 for the app, …) must not become build settings.
clean_env=(env -i "PATH=/usr/bin:/bin:/usr/sbin:/sbin" "HOME=$HOME" "TMPDIR=${TMPDIR:-/tmp}" "LANG=en_US.UTF-8")
if [ -n "${DEVELOPER_DIR:-}" ]; then clean_env+=("DEVELOPER_DIR=$DEVELOPER_DIR"); fi
if [ -n "${USER:-}" ]; then clean_env+=("USER=$USER"); fi

if [ "${1:-}" = --test ]; then
  cd "$here"
  exec "${clean_env[@]}" swift test --cache-path "$SPM_CACHE"
fi
[ $# -eq 0 ] || fail "unknown arguments: $*"

"${clean_env[@]}" xcrun --find metal >/dev/null 2>&1 \
  || fail "the Metal compiler is missing (xcodebuild -downloadComponent MetalToolchain)"

mkdir -p "$DERIVED" "$SPM_CACHE"
cd "$here"
"${clean_env[@]}" xcodebuild build \
  -scheme "$binary_name" \
  -configuration Release \
  -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath "$DERIVED" \
  -clonedSourcePackagesDirPath "$SPM_CACHE" \
  -quiet \
  CODE_SIGNING_ALLOWED=NO \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=YES \
  MACOSX_DEPLOYMENT_TARGET=15.0 \
  LD_RUNPATH_SEARCH_PATHS= \
  OTHER_LDFLAGS='$(inherited) -Wl,-rpath,/usr/lib/swift'

products="$DERIVED/Build/Products/Release"
binary="$products/$binary_name"
bundle="$products/$bundle_name"
[ -f "$binary" ] || fail "xcodebuild produced no $binary"
[ -d "$bundle" ] || fail "xcodebuild produced no $bundle_name"

# --- The helper: arm64 Mach-O, OS Swift runtime only. ---
rpaths() { otool -l "$1" | awk '/cmd LC_RPATH/ { getline; getline; print $2 }'; }
file -b "$binary" | grep -q 'Mach-O 64-bit executable arm64' || fail "$binary_name is not an arm64 Mach-O executable"
[ "$(lipo -archs "$binary")" = arm64 ] || fail "$binary_name is not arm64 only: $(lipo -archs "$binary")"
# The toolchain may add its own Swift library path; the app must not depend on the build machine's Xcode.
linked_rpaths="$(rpaths "$binary")"
while IFS= read -r path; do
  case "$path" in
    */Applications/*|*Xcode*|*/Toolchains/*)
      install_name_tool -delete_rpath "$path" "$binary"
      rewritten=1
      ;;
  esac
done <<< "$linked_rpaths"
if [ -n "${rewritten:-}" ]; then
  # install_name_tool invalidates the linker's ad-hoc signature; arm64 code must be signed to run.
  codesign --force --sign - "$binary"
fi
rpaths "$binary" | grep -qx /usr/lib/swift || fail "$binary_name has no /usr/lib/swift rpath"
if rpaths "$binary" | grep -Eq '/Applications/|Xcode|/Toolchains/'; then
  fail "$binary_name has an rpath into Xcode: $(rpaths "$binary" | tr '\n' ' ')"
fi
if otool -L "$binary" | tail -n +2 | grep -Eq '/Applications/|Xcode|/Toolchains/'; then
  fail "$binary_name links a library inside Xcode"
fi

# --- The shader bundle: the metallib, no code, no link out of the bundle. ---
[ -f "$bundle/Contents/Resources/default.metallib" ] || fail "$bundle_name has no Contents/Resources/default.metallib"
bundle_root="$(cd "$bundle" && pwd -P)"
while IFS= read -r -d '' link; do
  target="$(realpath "$link" 2>/dev/null)" || fail "$bundle_name has a dangling symlink: ${link#"$bundle/"}"
  case "$target" in
    "$bundle_root"/*) ;;
    *) fail "$bundle_name has a symlink out of the bundle: ${link#"$bundle/"}" ;;
  esac
done < <(find "$bundle" -type l -print0)
while IFS= read -r -d '' item; do
  if file -b "$item" | grep -q 'Mach-O'; then fail "$bundle_name contains Mach-O code: ${item#"$bundle/"}"; fi
done < <(find "$bundle" -type f -print0)

# --- Stage: replace each output in one rename, only when it changed. ---
mkdir -p "$bin_dir" "$resources_dir"
if ! cmp -s "$binary" "$staged_binary"; then
  tmp="$bin_dir/.$binary_name.$$"
  cp "$binary" "$tmp"
  chmod 0755 "$tmp"
  mv -f "$tmp" "$staged_binary"
fi
chmod 0755 "$staged_binary"
if ! diff -rq "$bundle" "$resources_dir/$bundle_name" >/dev/null 2>&1; then
  tmp="$resources_dir/.$bundle_name.$$"
  old="$resources_dir/.$bundle_name.old.$$"
  rm -rf "$tmp" "$old"
  ditto "$bundle" "$tmp"
  if [ -e "$resources_dir/$bundle_name" ]; then mv "$resources_dir/$bundle_name" "$old"; fi
  mv "$tmp" "$resources_dir/$bundle_name"
  rm -rf "$old"
fi
echo "build-helper.sh: staged $staged_binary and $resources_dir/$bundle_name"
