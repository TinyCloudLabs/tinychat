#!/usr/bin/env bash
# Phase 0 iOS Simulator launch performance probe.
# Usage: mobile/scripts/ios-perf-probe.sh <App.app> <out-dir> <device.txt>
# Runs 1 discarded warmup launch, then EXO_PERF_RUNS (default 5) cold launches and
# EXO_PERF_RUNS warm foreground launches, writing <out-dir>/perf.json and appending
# a summary table to $GITHUB_STEP_SUMMARY (when set).
set -uo pipefail

usage="usage: ios-perf-probe.sh <App.app> <out-dir> <device.txt>"
app=${1:?$usage}
out=${2:?$usage}
device_file=${3:?$usage}

runs=${EXO_PERF_RUNS:-5}
timeout_s=${EXO_PERF_TIMEOUT_SECONDS:-45}
settle_s=${EXO_PERF_SETTLE_SECONDS:-2}
fixture=${EXO_PERF_FIXTURE:-}
offline=${EXO_PERF_OFFLINE:-0}

[ -d "$app" ] || { echo "::error::no app bundle at $app"; exit 1; }
[ -s "$device_file" ] || { echo "::error::no device file at $device_file"; exit 1; }

bundle_id=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$app/Info.plist" 2>/dev/null || echo "xyz.tinycloud.home")
read -r runtime udid device <"$device_file"
[ -n "$udid" ] || { echo "::error::missing UDID in $device_file"; exit 1; }

mkdir -p "$out"
out=$(cd "$out" && pwd)
private_logs=$(mktemp -d)
launcher=""

cleanup() {
  trap - EXIT
  if [ -n "$launcher" ]; then
    kill "$launcher" 2>/dev/null || true
    wait "$launcher" 2>/dev/null || true
  fi
  xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true
  rm -rf "$private_logs"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

xcrun simctl bootstatus "$udid" -b >/dev/null || { echo "::error::simulator $udid did not boot"; exit 1; }
xcrun simctl install "$udid" "$app" || { echo "::error::install failed"; exit 1; }
xcrun simctl privacy "$udid" grant microphone "$bundle_id" >/dev/null 2>&1 || true

epoch_ms() {
  node -e 'process.stdout.write(String(Date.now()))'
}

wait_for_prefix() {
  local file=$1 prefix=$2 limit_s=$3
  local start=$SECONDS
  while [ $((SECONDS - start)) -lt "$limit_s" ]; do
    if grep -a -q "$prefix " "$file" 2>/dev/null; then
      grep -a "$prefix " "$file" | head -n 1 | sed "s/^.*$prefix //" | tr -d '\r'
      return 0
    fi
    sleep 0.1
  done
  return 1
}

run_cold_once() {
  local log_file=$1
  : >"$log_file"
  xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true
  sleep "$settle_s"
  local spawn_ms
  spawn_ms=$(epoch_ms)
  SIMCTL_CHILD_EXO_PERF=1 \
    SIMCTL_CHILD_EXO_APP_LOCK=off \
    SIMCTL_CHILD_EXO_PERF_FIXTURE="$fixture" \
    SIMCTL_CHILD_EXO_PERF_OFFLINE="$offline" \
    xcrun simctl launch --console-pty "$udid" "$bundle_id" >"$log_file" 2>&1 &
  launcher=$!
  local payload=""
  payload=$(wait_for_prefix "$log_file" "EXO_PERF" "$timeout_s" || true)
  kill "$launcher" 2>/dev/null || true
  wait "$launcher" 2>/dev/null || true
  launcher=""
  xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true
  if [ -z "$payload" ]; then
    echo "::error::iOS cold perf launch timed out waiting for EXO_PERF"
    return 1
  fi
  printf '%s %s\n' "$spawn_ms" "$payload"
}

cold_jsonl="$private_logs/cold.jsonl"
warm_jsonl="$private_logs/warm.jsonl"
: >"$cold_jsonl"
: >"$warm_jsonl"

# 1 discarded warmup launch.
run_cold_once "$private_logs/warmup.log" >/dev/null || exit 1

i=1
while [ "$i" -le "$runs" ]; do
  run_cold_once "$private_logs/cold-$i.log" >>"$cold_jsonl" || exit 1
  i=$((i + 1))
done

# Warm foreground resume series: keep one process alive and cycle Preferences -> Exo.
warm_console="$private_logs/warm-console.log"
: >"$warm_console"
SIMCTL_CHILD_EXO_PERF=1 \
  SIMCTL_CHILD_EXO_APP_LOCK=off \
  SIMCTL_CHILD_EXO_PERF_FIXTURE="$fixture" \
  SIMCTL_CHILD_EXO_PERF_OFFLINE="$offline" \
  xcrun simctl launch --console-pty "$udid" "$bundle_id" >"$warm_console" 2>&1 &
launcher=$!
wait_for_prefix "$warm_console" "EXO_PERF" "$timeout_s" >/dev/null || {
  echo "::error::iOS warm perf initial launch timed out"
  exit 1
}

j=1
while [ "$j" -le "$runs" ]; do
  xcrun simctl launch "$udid" com.apple.Preferences >/dev/null 2>&1 || true
  sleep "$settle_s"
  before_lines=$(wc -l <"$warm_console" | tr -d ' ')
  resume_spawn_ms=$(epoch_ms)
  xcrun simctl launch "$udid" "$bundle_id" >/dev/null 2>&1 || true

  start=$SECONDS
  resume_payload=""
  while [ $((SECONDS - start)) -lt "$timeout_s" ]; do
    resume_payload=$(tail -n +"$((before_lines + 1))" "$warm_console" 2>/dev/null | grep -a "EXO_PERF_RESUME " | head -n 1 | sed 's/^.*EXO_PERF_RESUME //' | tr -d '\r' || true)
    if [ -n "$resume_payload" ]; then
      break
    fi
    sleep 0.1
  done
  if [ -z "$resume_payload" ]; then
    echo "::error::iOS warm perf run $j timed out waiting for EXO_PERF_RESUME"
    exit 1
  fi
  printf '%s %s\n' "$resume_spawn_ms" "$resume_payload" >>"$warm_jsonl"
  j=$((j + 1))
done

kill "$launcher" 2>/dev/null || true
wait "$launcher" 2>/dev/null || true
launcher=""
xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true

node - "$cold_jsonl" "$warm_jsonl" "$out/perf.json" "$device" "$runtime" "$fixture" "$offline" <<'NODE'
const fs = require("node:fs");

const [coldPath, warmPath, outPath, device, runtime, fixture, offline] = process.argv.slice(2);

function median(values) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!valid.length) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round((sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100;
}

const coldRuns = fs
  .readFileSync(coldPath, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const space = line.indexOf(" ");
    const spawnMs = Number(line.slice(0, space));
    const data = JSON.parse(line.slice(space + 1));
    const startEpoch = data.processStartEpochMs > 0 ? data.processStartEpochMs : spawnMs;
    const marks = Object.fromEntries((data.exoMarks || []).map((m) => [m.name, m]));
    const timeOrigin = Number(data.timeOrigin || 0);
    const toFeedMs = marks["exo:feed-first-paint"]
      ? Math.round((timeOrigin + marks["exo:feed-first-paint"].startTime - startEpoch) * 100) / 100
      : null;
    const toSessionMs = marks["exo:session-settled"]
      ? Math.round((timeOrigin + marks["exo:session-settled"].startTime - startEpoch) * 100) / 100
      : null;
    const networkBeforeFeed = marks["exo:feed-first-paint"]
      ? (data.nonAppBeforeMark?.["exo:feed-first-paint"] ?? data.nonAppResourceCount ?? 0)
      : (data.nonAppResourceCount ?? 0);
    return {
      spawnMs,
      processStartEpochMs: data.processStartEpochMs ?? null,
      didFinishLaunchingEpochMs: data.didFinishLaunchingEpochMs ?? null,
      toFeedMs,
      toSessionMs,
      networkBeforeFeed,
      exoMarks: data.exoMarks || [],
    };
  });

const warmRuns = fs
  .readFileSync(warmPath, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const space = line.indexOf(" ");
    const spawnMs = Number(line.slice(0, space));
    const data = JSON.parse(line.slice(space + 1));
    const resumeMs = typeof data.wallMs === "number" ? Math.round((data.wallMs - spawnMs) * 100) / 100 : null;
    return { spawnMs, resumeMs, perfNowMs: data.perfNowMs ?? null };
  });

const networkCounts = coldRuns.map((r) => r.networkBeforeFeed).filter((v) => typeof v === "number");
const summary = {
  platform: "ios",
  generatedAt: new Date().toISOString(),
  device,
  runtime,
  fixture: fixture || null,
  offline: offline === "1",
  coldRuns,
  warmRuns,
  metrics: {
    "ios.coldToFeedMs": median(coldRuns.map((r) => r.toFeedMs)),
    "ios.coldToSessionSettledMs": median(coldRuns.map((r) => r.toSessionMs)),
    "ios.warmResumeMs": median(warmRuns.map((r) => r.resumeMs)),
    "ios.networkBeforeFeed": networkCounts.length ? Math.max(...networkCounts) : null,
  },
};

fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n");
NODE

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  node - "$out/perf.json" >>"$GITHUB_STEP_SUMMARY" <<'NODE'
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
console.log("### iOS Simulator Launch Performance");
console.log("");
console.log("| Metric | Value |");
console.log("|---|---:|");
for (const [k, v] of Object.entries(data.metrics)) {
  console.log(`| \`${k}\` | ${v === null ? "n/a" : v} |`);
}
console.log("");
NODE
fi
