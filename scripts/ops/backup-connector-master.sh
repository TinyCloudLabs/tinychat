#!/usr/bin/env bash
# One-off backup of CONNECTOR_CREDENTIAL_MASTER into the owner's TinyCloud Secrets (TC-3895).
# This backup covers only the key. Restoring it, or restoring older credential rows with it, requires
# separate approval because a deleted person's calendar sign-in could become readable again.
#
# The public log gets only fixed statuses, age ciphertext for the approval URL, and match=yes/no.
# The secret stays in runner memory except when sent on stdin to the CLI to seal it in the owner's vault.
# The temporary CLI profile, private diagnostics and waiting process are removed on exit.
# The manifest names one KV record and its own encryption key. No network-wide decrypt or listing.
# The CLI checks absence immediately before put; the concurrency group serializes this workflow,
# not writes from elsewhere. An existing value is read and compared, never written.
{ set +x; } 2>/dev/null
set -u
set +ae
umask 077
trap 'echo "match=no"' EXIT

# Keep the secret and check token in shell-local variables, out of child environments.
unset secret_value check_token
secret_value="${CONNECTOR_CREDENTIAL_MASTER:-}"
check_token="${GITHUB_TOKEN:-}"
unset CONNECTOR_CREDENTIAL_MASTER GITHUB_TOKEN TC_PRIVATE_KEY

secret_name="CONNECTOR_CREDENTIAL_MASTER"
profile="connector-master-backup"

if [[ "${GITHUB_REF:-}" != "refs/heads/main" ]]; then
  echo "ref=refused"
  exit 1
fi

owner_did="${OWNER_DID:-}"
if [[ ! "$owner_did" =~ ^did:pkh:eip155:[0-9]+:0x[0-9a-fA-F]{40}$ ]]; then
  echo "owner_did=invalid"
  exit 1
fi

if [[ -z "$secret_value" ]]; then
  echo "secret=${secret_name} value=missing"
  exit 1
fi

source_sha256="$(printf '%s' "$secret_value" | sha256sum | awk '{print $1}')"
if [[ ! "$source_sha256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "status=hash_failed"
  exit 1
fi
recipient="${AGE_RECIPIENT:-}"
if [[ ! "$recipient" =~ ^age1[a-z0-9]{58}$ ]] ||
   ! age --encrypt --recipient "$recipient" < /dev/null > /dev/null 2>&1; then
  echo "status=recipient_invalid"
  exit 1
fi

approval_timeout_seconds="${TC_BACKUP_APPROVAL_TIMEOUT_SECONDS:-10800}"
poll_sleep_seconds="${TC_BACKUP_POLL_SLEEP_SECONDS:-0.5}"

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/tc-backup-cmk.XXXXXX")"
if [[ -z "$work_dir" || ! -d "$work_dir" ]]; then
  echo "status=tempdir_failed"
  exit 1
fi
chmod 700 "$work_dir"
export TC_HOME="$work_dir/tc-home"
mkdir -p "$TC_HOME"
chmod 700 "$TC_HOME"

# Always run the pinned CLI version through npx; never pick up an unpinned tinycloud on PATH.
tc_cmd=(npx -y -p @tinycloud/cli@1.33.6 tinycloud)

login_pid=""
login_pgid=""

stop_login() {
  if [[ -n "$login_pgid" ]]; then
    kill -TERM -- "-$login_pgid" 2>/dev/null || true
  fi
  if [[ -n "$login_pid" ]]; then
    kill -TERM "$login_pid" 2>/dev/null || true
    wait "$login_pid" 2>/dev/null || true
  fi
  if [[ -n "$login_pgid" ]]; then
    kill -KILL -- "-$login_pgid" 2>/dev/null || true
  fi
  login_pid=""
  login_pgid=""
}

cleanup() {
  local exit_status=$?
  trap - EXIT
  stop_login
  if [[ -n "${work_dir:-}" && -d "$work_dir" ]]; then
    timeout 30 env -u TC_PRIVATE_KEY -u CONNECTOR_CREDENTIAL_MASTER "${tc_cmd[@]}" --no-diagnostic-logs --profile "$profile" auth logout \
      < /dev/null > /dev/null 2>&1 || true
    rm -rf "$work_dir"
  fi
  if [[ "$exit_status" = 0 ]]; then
    echo "match=yes"
  else
    echo "match=no"
  fi
  exit "$exit_status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 1. Create the ephemeral key-only profile in the ephemeral TC_HOME.
env -u TC_PRIVATE_KEY -u CONNECTOR_CREDENTIAL_MASTER "${tc_cmd[@]}" --no-diagnostic-logs init --name "$profile" --key-only --json \
  < /dev/null > "$work_dir/init.out" 2> "$work_dir/init.err"
if [[ $? -ne 0 ]]; then
  echo "status=init_failed"
  exit 1
fi

# 2. Write and verify the single-name manifest before starting sign-in.
manifest_path="$work_dir/manifest.json"
node - "$manifest_path" "$secret_name" "$owner_did" <<'NODE'
const fs = require("node:fs");
const [manifestPath, secretName, ownerDid] = process.argv.slice(2);
const expected = {
  manifest_version: 1,
  app_id: "xyz.tinycloud.tinychat-connector-master-backup",
  name: `One-off backup of ${secretName}`,
  space: "secrets",
  permissions: [
    {
      service: "tinycloud.kv",
      path: `vault/secrets/${secretName}`,
      actions: ["get", "put"],
      skipPrefix: true,
    },
    {
      service: "tinycloud.capabilities",
      path: "",
      actions: ["read"],
      skipPrefix: true,
    },
    {
      service: "tinycloud.encryption",
      space: "encryption",
      path: `urn:tinycloud:encryption:${ownerDid}:default/secrets/${secretName.toLowerCase()}`,
      actions: ["key.create", "decrypt"],
      skipPrefix: true,
    },
  ],
};
fs.writeFileSync(manifestPath, JSON.stringify(expected, null, 2) + "\n", { mode: 0o600 });
const loaded = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (JSON.stringify(loaded) !== JSON.stringify(expected)) {
  process.exit(1);
}
NODE
if [[ $? -ne 0 ]]; then
  echo "status=manifest_mismatch"
  exit 1
fi

# 3. Start one-tap OpenKey sign-in and hand off only an encrypted copy of the URL.
start_login() {
  if ! command -v setsid >/dev/null 2>&1; then
    echo "status=setsid_missing"
    exit 1
  fi
  : > "$work_dir/login.out"
  : > "$work_dir/login.err"
  : > "$work_dir/login.rc"
  setsid bash -c '
    rc_file="$1"; out_file="$2"; err_file="$3"; shift 3
    env -u TC_PRIVATE_KEY -u CONNECTOR_CREDENTIAL_MASTER "$@" < /dev/null > "$out_file" 2> "$err_file"
    printf "%s\n" "$?" > "$rc_file"
  ' _ "$work_dir/login.rc" "$work_dir/login.out" "$work_dir/login.err" \
    "${tc_cmd[@]}" --no-diagnostic-logs --profile "$profile" auth login \
      --method openkey \
      --manifest "$manifest_path" \
      --owner "$owner_did" \
      --expiry 1h \
      --no-renew \
      --no-popup \
      --json \
    < /dev/null > /dev/null 2>&1 &
  login_pid=$!
  login_pgid="$login_pid"
}

extract_approval_link() {
  node - "$work_dir/login.out" "$work_dir/login.err" <<'NODE'
const fs = require("node:fs");
const [outPath, errPath] = process.argv.slice(2);
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
const err = read(errPath);
const out = read(outPath);
const links = new Set();
const lines = err.split("\n");
// Only complete (newline-terminated) lines count.
for (let i = 0; i < lines.length - 1; i++) {
  const trimmed = lines[i].trim();
  if (/^https:\/\/\S+$/.test(trimmed)) links.add(trimmed);
}
try {
  const parsed = JSON.parse(out || "{}");
  if (parsed && typeof parsed === "object" && parsed.pending && typeof parsed.pending.approvalUrl === "string") {
    links.add(parsed.pending.approvalUrl.trim());
  }
} catch {}
if (links.size === 0) {
  process.stdout.write("NONE\n");
  process.exit(0);
}
if (links.size > 1) {
  process.stdout.write("INVALID\n");
  process.exit(0);
}
const [url] = [...links];
if (!/^https:\/\/openkey\.so\/a\/[A-Za-z0-9_-]+#\S+$/.test(url)) {
  process.stdout.write("INVALID\n");
  process.exit(0);
}
process.stdout.write(`OK ${url}\n`);
NODE
}

classify_login_exit() {
  local rc="$1"
  node - "$rc" "$work_dir/login.out" "$work_dir/login.err" "$manifest_path" "$owner_did" <<'NODE'
const fs = require("node:fs");
const [rc, outPath, errPath, manifestPath, ownerDid] = process.argv.slice(2);
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
const outText = read(outPath);
const errText = read(errPath);
let out = {};
try { out = JSON.parse(outText || "{}"); } catch {}
if (!out || typeof out !== "object") out = {};

let errorCode = "";
for (let i = 0; i < errText.length; i++) {
  if (errText[i] !== "{") continue;
  for (let end = errText.length; end > i; end--) {
    if (errText[end - 1] !== "}") continue;
    try {
      const parsed = JSON.parse(errText.slice(i, end));
      if (parsed && typeof parsed === "object" && parsed.error && typeof parsed.error.code === "string") {
        errorCode = parsed.error.code;
        i = end - 1;
        break;
      }
    } catch {}
  }
}

if (rc === "0" && out.authenticated === true) {
  if (Array.isArray(out.declined) && out.declined.length > 0) {
    process.stdout.write("DECLINED\n");
    process.exit(0);
  }
  const expected = JSON.parse(read(manifestPath)).permissions;
  const secretsSpace = `tinycloud:${ownerDid.slice(4).toLowerCase()}:secrets`;
  const tuples = (permissions) => permissions.flatMap((p) => {
    const { service, path, actions } = p;
    const raw = service === "tinycloud.encryption";
    const space = raw ? (p.space ?? "encryption") : (p.space ?? "secrets");
    return actions.map((action) => JSON.stringify([
      service,
      space.toLowerCase() === secretsSpace ? "secrets" : space,
      raw ? path.replace(/0x[0-9a-fA-F]{40}/, (address) => address.toLowerCase()) : path,
      action.startsWith(`${service}/`) ? action : `${service}/${action}`,
    ]));
  }).sort();
  try {
    process.stdout.write(JSON.stringify(tuples(out.permissions)) === JSON.stringify(tuples(expected))
      ? "SIGNED_IN\n" : "SCOPE_REFUSED\n");
  } catch {
    process.stdout.write("SCOPE_REFUSED\n");
  }
  process.exit(0);
}
if (rc === "8") {
  const hasPendingUrl = Boolean(out.pending && typeof out.pending.approvalUrl === "string" && out.pending.approvalUrl.trim());
  process.stdout.write(hasPendingUrl ? "PENDING_LINK\n" : "PENDING_UNAVAILABLE\n");
  process.exit(0);
}
if (rc === "3") {
  process.stdout.write("EXPIRED\n");
  process.exit(0);
}
if (rc === "5") {
  process.stdout.write("REFUSED\n");
  process.exit(0);
}
const safeCode = /^[A-Z0-9_]{1,64}$/.test(errorCode) ? errorCode : "";
process.stdout.write(safeCode ? `FAILED ${safeCode}\n` : "FAILED\n");
NODE
}

post_link_check() {
  local http body="$work_dir/check-run.json"
  [[ -n "$check_token" && "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ &&
     "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]] || return 1
  jq -nc --arg sha "$GITHUB_SHA" --arg run "$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT" --arg text "$1"$'\n' \
    '{name:"Run data",head_sha:$sha,external_id:$run,conclusion:"neutral",output:{title:"Run data",summary:"Run data",text:$text}}' \
    > "$body" 2>/dev/null || return 1
  http="$(printf 'Authorization: Bearer %s\n' "$check_token" |
    curl -q --silent --fail --max-time 15 --output /dev/null --write-out '%{http_code}' \
      --header @- --header 'Accept: application/vnd.github+json' --header 'Content-Type: application/json' \
      --data-binary "@$body" 'https://api.github.com/repos/TinyCloudLabs/tinychat/check-runs' 2>/dev/null)" || return 1
  [[ "$http" == 201 ]]
}

delivered_url=""
deliver_link() {
  local link_state approval_url encrypted
  link_state="$(extract_approval_link)"
  case "$link_state" in
    NONE) return ;;
    OK\ *) approval_url="${link_state#OK }" ;;
    *) echo "status=approval_link_refused"; exit 1 ;;
  esac
  [[ "$approval_url" != "$delivered_url" ]] || return 0
  if [[ -n "$delivered_url" ]]; then
    echo "status=approval_link_changed"
    exit 1
  fi
  if ! encrypted="$(printf '%s\n' "$approval_url" | age --armor --encrypt --recipient "$recipient" 2> "$work_dir/age.err")"; then
    echo "status=link_delivery_failed"
    exit 1
  fi
  printf '%s\n' "$encrypted"
  if ! post_link_check "$encrypted"; then
    echo "status=link_delivery_failed"
    exit 1
  fi
  unset check_token
  delivered_url="$approval_url"
}

deadline="$(( $(date +%s) + approval_timeout_seconds ))"
unavailable_retries=0
start_login

while true; do
  if [[ "$(date +%s)" -ge "$deadline" ]]; then
    echo "status=approval_timeout"
    exit 1
  fi
  deliver_link

  if [[ -s "$work_dir/login.rc" ]] || ! kill -0 "$login_pid" 2>/dev/null; then
    wait "$login_pid" 2>/dev/null || true
    login_pid=""
    login_pgid=""
    # The CLI may have flushed its pending link just before exit.
    deliver_link

    rc="$(tr -d '[:space:]' < "$work_dir/login.rc" 2>/dev/null || true)"
    [[ -n "$rc" ]] || rc="1"
    outcome="$(classify_login_exit "$rc")"
    case "$outcome" in
      SIGNED_IN)
        if [[ "$(date +%s)" -ge "$deadline" ]]; then
          echo "status=approval_timeout"
          exit 1
        fi
        if [[ -z "$delivered_url" ]]; then
          echo "status=link_delivery_failed"
          exit 1
        fi
        break
        ;;
      SCOPE_REFUSED)
        echo "status=permission_scope_refused"
        exit 1
        ;;
      DECLINED)
        echo "status=permission_declined"
        exit 1
        ;;
      PENDING_LINK)
        unavailable_retries=0
        if [[ "$(date +%s)" -ge "$deadline" ]]; then
          echo "status=approval_timeout"
          exit 1
        fi
        sleep "$poll_sleep_seconds"
        start_login
        continue
        ;;
      PENDING_UNAVAILABLE)
        unavailable_retries=$((unavailable_retries + 1))
        if [[ "$unavailable_retries" -ge 3 ]]; then
          echo "status=login_unavailable"
          exit 1
        fi
        if [[ "$(date +%s)" -ge "$deadline" ]]; then
          echo "status=approval_timeout"
          exit 1
        fi
        sleep "$poll_sleep_seconds"
        start_login
        continue
        ;;
      EXPIRED)
        echo "status=approval_expired"
        exit 1
        ;;
      REFUSED)
        echo "status=approval_refused"
        exit 1
        ;;
      FAILED\ *)
        echo "status=login_failed code=${outcome#FAILED }"
        exit 1
        ;;
      *)
        echo "status=login_failed"
        exit 1
        ;;
    esac
  fi

  sleep "$poll_sleep_seconds"
done

# 4. After approval and before any write, verify whoami ownerDid == OWNER_DID (exact chain ID, case-insensitive address).
env -u TC_PRIVATE_KEY -u CONNECTOR_CREDENTIAL_MASTER "${tc_cmd[@]}" --no-diagnostic-logs --profile "$profile" auth whoami --json \
  < /dev/null > "$work_dir/whoami.out" 2> "$work_dir/whoami.err"
if [[ $? -ne 0 ]]; then
  echo "status=owner_check_failed"
  exit 1
fi

owner_check="$(
  node - "$work_dir/whoami.out" "$owner_did" <<'NODE'
const fs = require("node:fs");
const [whoamiPath, wantRaw] = process.argv.slice(2);
const pkhRe = /^did:pkh:eip155:(\d+):(0x[0-9a-fA-F]{40})$/;
const norm = (did) => {
  const base = String(did || "").split("#")[0];
  const m = pkhRe.exec(base);
  return m ? `did:pkh:eip155:${m[1]}:${m[2].toLowerCase()}` : "";
};
let data;
try {
  data = JSON.parse(fs.readFileSync(whoamiPath, "utf8"));
} catch {
  process.stdout.write("INVALID\n");
  process.exit(0);
}
if (!data || typeof data !== "object" || data.authenticated === false) {
  process.stdout.write("UNAUTHENTICATED\n");
  process.exit(0);
}
const have = norm(data.ownerDid);
const want = norm(wantRaw);
if (!have || !want || have !== want) {
  process.stdout.write("MISMATCH\n");
  process.exit(0);
}
process.stdout.write("MATCH\n");
NODE
)"

if [[ "$owner_check" != "MATCH" ]]; then
  echo "status=owner_mismatch"
  exit 1
fi

# 5. Add-only existence check before writing: uses tinycloud.kv/get only, never lists other secrets and never decrypts.
env -u TC_PRIVATE_KEY -u CONNECTOR_CREDENTIAL_MASTER "${tc_cmd[@]}" --no-diagnostic-logs --profile "$profile" secrets wait "$secret_name" \
  --timeout 0 --owner "$owner_did" --json \
  < /dev/null > "$work_dir/exists.out" 2> "$work_dir/exists.err"
exists_rc=$?

exists_state="$(
  node - "$exists_rc" "$work_dir/exists.out" "$secret_name" <<'NODE'
const fs = require("node:fs");
const [rc, outPath, name] = process.argv.slice(2);
let out = {};
try { out = JSON.parse(fs.readFileSync(outPath, "utf8") || "{}"); } catch {}
if (!out || typeof out !== "object") out = {};
const hasName = (arr) => Array.isArray(arr) && arr.includes(name);
if (rc === "0" && out.status === "ready" && (hasName(out.names) || hasName(out.present))) {
  process.stdout.write("PRESENT\n");
} else if (rc === "8" && out.status === "pending" && hasName(out.pending) && !hasName(out.present)) {
  process.stdout.write("ABSENT\n");
} else {
  process.stdout.write("ERROR\n");
}
NODE
)"

verify_readback() {
  local stored_sha256 get_rc
  stored_sha256="$(
    set -o pipefail
    env -u TC_PRIVATE_KEY -u CONNECTOR_CREDENTIAL_MASTER "${tc_cmd[@]}" --no-diagnostic-logs --profile "$profile" secrets get "$secret_name" --raw \
      < /dev/null 2> "$work_dir/get.err" | sha256sum | awk '{print $1}'
  )"
  get_rc=$?
  [[ "$get_rc" -eq 0 && "$stored_sha256" == "$source_sha256" ]]
}

if [[ "$exists_state" == "PRESENT" ]]; then
  echo "status=already_present"
  verify_readback
  exit $?
elif [[ "$exists_state" != "ABSENT" ]]; then
  echo "status=existence_check_failed"
  exit 1
fi

# 6. Write the secret via stdin only (never argv, never a file, never exported env).
printf '%s' "$secret_value" \
  | env -u TC_PRIVATE_KEY -u CONNECTOR_CREDENTIAL_MASTER "${tc_cmd[@]}" --no-diagnostic-logs --profile "$profile" secrets put "$secret_name" --stdin \
    > "$work_dir/put.out" 2> "$work_dir/put.err"
if [[ $? -ne 0 ]]; then
  echo "status=write_failed"
  exit 1
fi

# 7. A successful write is not a verified backup.
verify_readback
exit $?
