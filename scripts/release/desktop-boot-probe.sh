#!/usr/bin/env bash
# Phase 0 desktop boot-timing probe (cold / warm / blackhole) using EXO_PERF_PROBE=1.
# Bash 3.2 compatible for macOS runners; also runs against Linux WebKitGTK builds.
#
# Usage:
#   desktop-boot-probe.sh --mode <cold|warm|blackhole> --runs <n> --out <out.jsonl> \
#     [--wait-text <text>] [--wait-mark <mark>] [--timeout <sec>] [--work-dir <dir>] <bin-or-.app>
set -uo pipefail

usage='usage: desktop-boot-probe.sh [--mode cold|warm|blackhole] [--runs N] [--out out.jsonl] [--wait-text str] [--wait-mark mark] [--timeout sec] [--work-dir dir] <bin-or-.app>'

mode="cold"
runs=10
out=""
wait_text=""
wait_mark=""
timeout_s="${EXO_PERF_PROBE_SECONDS:-30}"
work_dir=""

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      mode=${2:?$usage}
      shift 2
      ;;
    --runs)
      runs=${2:?$usage}
      shift 2
      ;;
    --out)
      out=${2:?$usage}
      shift 2
      ;;
    --wait-text)
      wait_text=${2:?$usage}
      shift 2
      ;;
    --wait-mark)
      wait_mark=${2:?$usage}
      shift 2
      ;;
    --timeout)
      timeout_s=${2:?$usage}
      shift 2
      ;;
    --work-dir)
      work_dir=${2:?$usage}
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "::error::unknown option $1" >&2
      echo "$usage" >&2
      exit 2
      ;;
    *)
      break
      ;;
  esac
done

target=${1:?$usage}
[ -n "$out" ] || { echo "::error::--out is required" >&2; exit 2; }

case "$mode" in
  cold|warm|blackhole) ;;
  *) echo "::error::mode is '$mode', expected cold, warm, or blackhole" >&2; exit 2 ;;
esac

case "$runs" in
  ''|*[!0-9]*) echo "::error::--runs '$runs' is not an integer" >&2; exit 2 ;;
esac

resolve_bin() {
  local p=$1
  if [ -d "$p" ] && [ -f "$p/Contents/Info.plist" ]; then
    local exe=""
    if command -v plutil >/dev/null 2>&1; then
      exe=$(plutil -extract CFBundleExecutable raw "$p/Contents/Info.plist" 2>/dev/null || true)
    fi
    if [ -n "$exe" ] && [ -x "$p/Contents/MacOS/$exe" ]; then
      printf '%s\n' "$p/Contents/MacOS/$exe"
      return 0
    fi
    local candidate
    for candidate in "$p/Contents/MacOS/"*; do
      if [ -x "$candidate" ]; then
        printf '%s\n' "$candidate"
        return 0
      fi
    done
    return 1
  fi
  [ -x "$p" ] || return 1
  printf '%s\n' "$p"
}

bin=$(resolve_bin "$target") || { echo "::error::no executable desktop binary at $target" >&2; exit 2; }

if [ -n "$work_dir" ]; then
  mkdir -p "$work_dir"
  owns_work=0
else
  work_dir=$(mktemp -d)
  owns_work=1
fi

cleanup() {
  if [ "$owns_work" = "1" ] && [ -n "$work_dir" ] && [ -d "$work_dir" ]; then
    rm -rf "$work_dir"
  fi
}
trap cleanup EXIT

mkdir -p "$(dirname "$out")"
: > "$out"

epoch_ms() {
  node -e 'process.stdout.write(String(Date.now()))'
}

make_profile() {
  local label=$1
  local pdir
  pdir=$(mktemp -d "$work_dir/${label}-XXXXXX")
  mkdir -p "$pdir/home/.local/share" "$pdir/home/.cache" "$pdir/home/.config" "$pdir/home/Library" "$pdir/char-vault" "$pdir/run" "$pdir/tmp"
  chmod 700 "$pdir/run" "$pdir/char-vault"
  printf '%s\n' "$pdir"
}

run_once() {
  local pdir=$1
  local run_index=$2
  local record=$3
  local run_log="$pdir/stdout-${run_index}.log"
  local err_log="$pdir/stderr-${run_index}.log"
  local marker="$pdir/marker-${run_index}"
  : > "$marker"

  local spawn_ms
  spawn_ms=$(epoch_ms)

  local hard_limit=$((timeout_s + 15))
  local pid=""
  local killer_pid=""

  if [ "$mode" = "blackhole" ]; then
    env -i \
      PATH="$PATH" \
      DISPLAY="${DISPLAY:-}" \
      HOME="$pdir/home" \
      TMPDIR="$pdir/tmp" \
      CHAR_VAULT_BASE="$pdir/char-vault" \
      XDG_DATA_HOME="$pdir/home/.local/share" \
      XDG_CACHE_HOME="$pdir/home/.cache" \
      XDG_CONFIG_HOME="$pdir/home/.config" \
      XDG_RUNTIME_DIR="$pdir/run" \
      NO_AT_BRIDGE=1 \
      HTTP_PROXY="http://127.0.0.1:9" \
      HTTPS_PROXY="http://127.0.0.1:9" \
      http_proxy="http://127.0.0.1:9" \
      https_proxy="http://127.0.0.1:9" \
      NO_PROXY="localhost,127.0.0.1,::1,tauri.localhost" \
      EXO_PERF_PROBE=1 \
      EXO_PERF_PROBE_SECONDS="$timeout_s" \
      EXO_PERF_PROBE_WAIT_TEXT="$wait_text" \
      EXO_PERF_PROBE_WAIT_MARK="$wait_mark" \
      "$bin" >"$run_log" 2>"$err_log" &
  else
    env -i \
      PATH="$PATH" \
      DISPLAY="${DISPLAY:-}" \
      HOME="$pdir/home" \
      TMPDIR="$pdir/tmp" \
      CHAR_VAULT_BASE="$pdir/char-vault" \
      XDG_DATA_HOME="$pdir/home/.local/share" \
      XDG_CACHE_HOME="$pdir/home/.cache" \
      XDG_CONFIG_HOME="$pdir/home/.config" \
      XDG_RUNTIME_DIR="$pdir/run" \
      NO_AT_BRIDGE=1 \
      EXO_PERF_PROBE=1 \
      EXO_PERF_PROBE_SECONDS="$timeout_s" \
      EXO_PERF_PROBE_WAIT_TEXT="$wait_text" \
      EXO_PERF_PROBE_WAIT_MARK="$wait_mark" \
      "$bin" >"$run_log" 2>"$err_log" &
  fi
  pid=$!

  (
    sleep "$hard_limit"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  ) >/dev/null 2>&1 &
  killer_pid=$!

  local rc=0
  wait "$pid" || rc=$?
  kill "$killer_pid" 2>/dev/null || true
  wait "$killer_pid" 2>/dev/null || true

  if [ "$record" = "1" ] && [ "$run_index" = "1" ] && [ "$(uname -s)" = "Darwin" ]; then
    echo "macOS WebKit/Library dirs created on first run:"
    find "$pdir/home/Library" -maxdepth 3 -newer "$marker" 2>/dev/null | head -n 40 || true
  fi

  local probe_line
  probe_line=$(grep -m1 '^\[EXO_PERF_PROBE\] ' "$run_log" || true)
  if [ -z "$probe_line" ]; then
    local err_lines
    err_lines=$(wc -l < "$err_log" 2>/dev/null | tr -d '[:space:]' || echo 0)
    echo "::error::desktop perf probe run $run_index ($mode) exited with $rc without emitting [EXO_PERF_PROBE] (stderr lines: ${err_lines:-0})" >&2
    return 1
  fi

  if [ "$record" = "1" ]; then
    local json_part="${probe_line#\[EXO_PERF_PROBE\] }"
    node - "$mode" "$run_index" "$spawn_ms" "$json_part" >>"$out" <<'NODE'
const [mode, runIndex, spawnMs, rawProbe] = process.argv.slice(2);
const probe = JSON.parse(rawProbe);
process.stdout.write(
  JSON.stringify({
    mode,
    run: Number(runIndex),
    spawnWallMs: Number(spawnMs),
    probe,
  }) + "\n",
);
NODE
  fi
}

shared_profile=""
if [ "$mode" = "warm" ]; then
  shared_profile=$(make_profile "warm")
  run_once "$shared_profile" "0" "0" || exit 1
  sleep 1
fi

i=1
while [ "$i" -le "$runs" ]; do
  if [ "$mode" = "warm" ]; then
    run_profile="$shared_profile"
  else
    run_profile=$(make_profile "$mode-$i")
  fi
  run_once "$run_profile" "$i" "1" || exit 1
  i=$((i + 1))
  sleep 1
done
