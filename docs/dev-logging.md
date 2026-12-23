# TinyCloud One development logs

Development builds write one JSON object per line. Each entry has `at`,
`kind`, and `source_id` (null for session, request, and native bridge events).
Note events use the recording ID as `source_id`. Request paths omit query
strings and variable path segments. Bridge events contain plugin and method
names, duration, and outcome; they never contain arguments or results.
Capacitor's own `loggingBehavior` stays `none` because it cannot redact
secure storage and OpenKey payloads. Release builds do not enable these sinks.

## Desktop (Tauri debug/dev)

```sh
tail -F "$HOME/Library/Logs/xyz.tinycloud.exo/exo-dev.log"
# Filter one recording:
tail -F "$HOME/Library/Logs/xyz.tinycloud.exo/exo-dev.log" | jq -c 'select(.source_id == "RECORDING_ID")'
```

Native recorder, Whisper, and uploader tracing also goes to Tauri's stdout
and this file at info level. The file rotates at about 5 MiB to
`exo-dev.log.1`.

## iOS device build (`xyz.tinycloud.home.dev`)

The debug app writes to `Library/Logs/exo-dev.log` in its app data container
and mirrors each line to unified logging with subsystem
`xyz.tinycloud.exo.dev`, category `app`. The file can be pulled over Wi-Fi
from a paired device:

```sh
xcrun devicectl list devices
xcrun devicectl device copy from --device DEVICE_ID \
  --domain-type appDataContainer --domain-identifier xyz.tinycloud.home.dev \
  --source Library/Logs/exo-dev.log --destination ./exo-ios-dev.log
tail -f ./exo-ios-dev.log
```

Run the copy command again to get new lines; the app container file is not a
live stream on the Mac. Its rotated predecessor is
`Library/Logs/exo-dev.log.1`.

## Android debug build

Android Debug uses the same `xyz.tinycloud.home` application ID as release. Logging is enabled
by `BuildConfig.DEBUG`.

```sh
adb devices
adb -s DEVICE_ID logcat -v raw ExoDev:I '*:S'
# For a Wi-Fi debugging session first: adb connect HOST:PORT
```

## Vite web development

Run `bun run --cwd frontend dev` and read the browser DevTools Console.
Every app log line is plain JSON. Production Vite builds do not emit it.

## Backend HTTP correlation (TC-959)

Canonical source: `TinyCloudLabs/tinycloud-dev` commit
`76bd10752a52f179ac2a49214f488236d02f8192`,
`ops/logging/request-id.md`. The exact `request-id-vectors.json` corpus is
vendored at `backend/src/__tests__/fixtures/request-id-vectors.json`
(SHA256 `d995cd9065a9e1c51bc4d3ed041c3bf2a0363e9a04a90f1d07914437d8dd9a80`).
Tests exercise all raw-value cases, including padding/newline rejection,
and real HTTP field occurrences, including identical duplicate header lines.

Every HTTP response, including authentication, CSRF, parser and routing failures,
has `X-Request-Id`. Accept only the canonical 36-character RFC 9562 UUID format:
versions 1–8 and variant `10xx` (the fourth group starts with `8`, `9`, `a` or
`b`). Input is case-insensitive and accepted IDs are lowercased. Nil, max,
nonhex, wrong length/version/variant, empty, duplicate and comma-folded values
are rejected. Absent or rejected input gets a fresh UUID v4.
The typed request event's boolean `request_id_replaced` is `true` only when an
incoming header was rejected; it is `false` for accepted or absent input.
Rejected bytes are never logged. The header is correlation metadata, not an
authentication or tenant identity.

The same request ID is forwarded only on request-scoped or explicitly attributed
queued first-party ptx-dev and ptx-batch calls. `TRANSCRIPTION_API_URL` and
`PRIVATE_CLOUD_TRANSCRIPTION_API_URL` select destinations; **neither implicitly
classifies a destination as first-party**. Separately set the nonsecret
`REQUEST_ID_FIRST_PARTY_ORIGINS` to a comma-separated list of bare HTTP(S)
origins owned by the operator. Scheme, canonical host and effective port must
match exactly. Empty means no request-ID forwarding; invalid entries refuse
startup without echoing the configuration. Paths, hostname suffixes and
webhook status do not confer trust. Do not classify Google, Vexa, Tinfoil or
any other third party.

The allowlist requires a separate reviewed configuration rollout and authorized
end-to-end verification before claiming production correlation. Code-only
approval does not establish it; default deny remains until explicitly configured.

Both PTX clients refuse to follow redirects (including 302 and 307), so neither
the request ID nor credentials reach a redirect destination. Transport retries
to a classified origin retain the same ID. No global fetch hook forwards IDs to
third-party requests. Unattributed background calls send no request ID.
There is no backend OpenKey HTTP client: OpenKey signing runs in the web/native
clients and the backend verifies the session locally.

`TranscriptDeliveryWorker` detaches its shared drain, timers, sweep and cleanup
from the initiating HTTP context. An admitted wake carries only its own request
ID on the **in-memory queue item**; processing restores a fresh scope with that
ID, not the original request or emitter. Overlapping tenants therefore retain
their own IDs even after their webhook responses finish. Coalesced duplicate
wakes retain the first admitted item's origin rather than relabeling its work.
No request ID is persisted in delivery state or pending create intents.
Recovery, retries and sweeps without a retained queue-item origin send **no
request-ID header**, including when an HTTP caller triggers the sweep. This is
an explicit restart/retry correlation gap, not durable async end-to-end tracing.

Private transcription's `X-Correlation-Id` remains an **independent** contract:
its existing UUID acceptance/minting, response header, `error.correlation_id`
and forwarding to ptx-batch are unchanged. When both headers are valid and
different, neither overwrites the other. A legacy correlation-only client still
gets its original correlation ID and a separately minted request ID.
Authentication/CSRF rejection before that router still has no correlation ID.
Both headers are exposed by CORS.
The stricter request-ID predicate does not narrow legacy correlation-ID syntax.

One JSON `tinychat_request` event is emitted when the response finishes, or when
the client disconnects first:

```json
{"event":"tinychat_request","request_id":"12345678-abcd-4abc-8abc-123456789abc","request_id_replaced":false,"method":"POST","route":"/api/chat","status":200,"duration_ms":2.5,"stream":"done","credits":13,"account_hash":"<64 hex>"}
```

`method` is a known HTTP method or `OTHER`; `status` and `duration_ms` are
numeric. `status` is `499` when the client closed the connection before any
response was sent. `route` is the registered **route template**: the string
template of the app-level mount (recorded by `recordMountTemplates`, e.g.
`/api/connectors/webhooks/:source/:token`) followed by Express's terminal route
template. Early middleware failures and unmatched requests use `unmatched`.
Never use `baseUrl`, `originalUrl`, path parameters or query strings: even a
router mount can contain credentials. `baseUrl` is only compared with the value
seen when the mount template was recorded, never copied. `correlation_id` is
optional and admitted only as a UUID from the response header.

TC-2537 adds four optional fields. The streaming chat routes (`POST /api/chat`,
`POST /api/agent/chat`) set `stream` (`done`, `error` or `aborted`) and, for an
error or a server-side transport failure, a fixed `code` (for example
`upstream_failed`, `turn_timeout`, `transport_failed`). A stream that ended in
`error` also carries `failure_cause` (TC-3462): `model` when the model's own
output broke the reply (charged, `docs/credits.md`), else `ours`. It names who
caused the failure, not whether it was charged: a `turn_timeout` is `ours` and
still charged what it used, so read `credits` for the charge. `credits` is the credits
recorded for the request, when any were charged; those handlers are wrapped in
`recordAfterHandler`, so the record waits until the post-stream charge is
recorded (at most 30 seconds after the response ended). `account_hash` is
`hex(HMAC-SHA256(REQUEST_LOG_HMAC_KEY, "account\0" || lowercase address))` of
the authenticated caller: a pseudonym that only the key holder can recompute
for a known address. Without a valid key (at least 32 decoded bytes) the field
is omitted and the backend still boots. The record is best effort: building or
writing it never throws into, delays or fails a request.

While an HTTP request or explicitly attributed queue-item context is active,
console and dependency stdout/stderr payloads are replaced with fixed
`tinychat_request_diagnostic` events containing
only `request_id` and `level` (`info` or `error`). Arbitrary JSON is not trusted
as a typed event. The terminal error handler also drops error names, messages
and properties. Diagnostics carry no account, wallet, tenant, capability,
meeting ID, transcript or keyed identity field; the only identity in any of these
events is the request record's keyed `account_hash` (TC-2537, its own key, not
`LOG_HASH_SALT`). The detached worker lifecycle also keeps payload-safe logging:
unattributed diagnostics are `tinychat_background_diagnostic` events containing
only `event` and `level`, with no request or identity field.
Other startup/background logging and native writes that bypass JavaScript
console/stream APIs are outside these opted-in scopes; this change is not a
backend-wide log shipping/redaction cutover.
Outside the opted-in scopes, stream writes preserve the original receiver,
argument list and callback overloads, including `write(chunk, undefined, callback)`.

Regression checks (synthetic localhost HTTP and subprocess output only):

```sh
bun test backend/src/__tests__/request-id.test.ts backend/src/__tests__/index-wiring.test.ts backend/src/__tests__/request-log-boundary.test.ts backend/src/__tests__/transcript-delivery.test.ts backend/src/__tests__/request-record.test.ts
```


## Backend private log shipper (TC-2136)

The production backend's stdout/stderr go to a private Better Stack source (`tinychat-backend`) so a failed boot or a
provider refusal can be read without public Phala logs. Same pattern as tinycloud-node and ptx-batch.

- **Capture.** dockerd's GELF log driver (UDP, host loopback `127.0.0.1:12201`, `mode: non-blocking`) copies the
  `tinychat-backend` container's stdout/stderr to the `log-shipper` Vector sidecar in `docker-compose.phala.yml`. No
  docker socket, no shared volume. The local json-file copy stays, so `docker logs` is unchanged.
- **Independence.** The backend has no `depends_on` on the shipper. GELF is non-blocking with a bounded buffer and the
  sink buffer drops when full, so a stopped shipper loses log copies and nothing else. The sidecar starts on its own; a
  backend that exits at boot is restarted by Compose into an already-listening socket, so its startup lines ship.
- **Token.** `BETTERSTACK_SOURCE_TOKEN` (GitHub secret in `production-api`) reaches the sidecar like the other
  secrets: step `env:`, env-file `printf`, Compose `${BETTERSTACK_SOURCE_TOKEN:-}`. The sidecar writes it to a tmpfs file
  and unsets it. Unset = the sidecar idles (no crash loop, nothing shipped). The ingest host is fixed in
  `log-shipper/vector.yaml`.
- **Config.** `log-shipper/vector.yaml` is canonical; the Compose `VECTOR_CONFIG_YAML` is that file with every `$`
  doubled (a test fails if they differ). `log-shipper/fields.json` is a verbatim copy of the whole
  `ops/logging/fields.json` in `tinycloud-dev` (its `check-drift` compares bytes); change the schema there first.
- **What ships.** Only these events, typed fields only, no message text: `backend_startup` (info/warn),
  `backend_startup_failed` (`phase`: `startup_fatal` | `main_rejected`; closed `failure` class),
  `backend_uncaught_exception` (class name only; Bun prints an unhandled rejection the same way),
  `backend_alert` (`alert=true` lines), `backend_log_error` (other stderr lines and closed calendar failure diagnostics),
  `backend_storage_lane_wait` (typed queue-wait diagnostics), `backend_diagnostic_summary` (bounded interval counts), the four hosted-AssemblyAI
  JSON events (`assemblyai_provider_blocked`, `_provider_recovered`, `_jobs_failed_in_a_row`, `_worker_heartbeat`),
  the two retention-sweep events (`retention_sweep_stalled`, `alert:true`, with `indexes_unreadable`, `errors`, `overdue_rows` and
  `consecutive_passes` counts only: the content sweep has failed for about 30 minutes or a row is over an hour past its 14-day
  deadline, repeated at most every 30 minutes; `retention_sweep_recovered` once it clears; event names stay under 32 characters
  or the redaction transform rewrites them), the `transcriber_purge_summary` counts (below),
  `bot_history_key_waiting` (`warn`, `count` 0 to 1000 only: bots tried in one history pass that had no usable key; retries back
  off, so it is not a total; in its own lane of 10 per minute and outside `other_count`), the per-request `tinychat_request` record (TC-2537) and the
  `trustbot_read_settled` record for each owner-read attempt (TC-4423, below).
  Everything else is dropped, not redacted: free text, stack frames, lines over 2048 characters.
  A redaction transform (DIDs, `0x` addresses, JWTs, bearer tokens, URLs, emails, long base64) runs first as a second
  barrier, except on `tinychat_request` lines, whose 64-hex `account_hash` it would erase; the allowlist checks each
  of their fields against a strict pattern instead.
- **Calendar auto-join events (TC-4406).** `calendar_autojoin_tick` carries `tenants`, `rows`, `scans`,
  `timers_due` (armed due-time timers), `scan_complete` and `duration_ms`. The worker emits on the first
  tick, when counts or scan health change, every five minutes and on every incomplete scan. A failed
  tenant reconciliation also marks its tick incomplete. `calendar_autojoin_decision` carries a closed
  `reason`, ISO `start` and optional 12-hex `tenant_hash` when `REQUEST_LOG_HMAC_KEY` is configured. The two
  outsider-influenced reasons, `not_accepted` and `event_ineligible`, carry neither: an outsider picks an
  invitation's start time, and the account pseudonym would tie that time to the tenant's other lines. They carry
  `invite_hash`: the 12-hex prefix of HMAC-SHA256 over the same key with the label `calendar-invite`, the
  UTC month and the lowercase address. It differs from `tenant_hash` and links only to other invitation decisions
  of the same month. They keep their own 20/minute lane.
  `tenant_hash` is the prefix of the existing keyed monthly request pseudonym. A `sent` decision includes
  an ownership transition that goes straight to `stop_pending`; terminal outcomes are separate events.
  A changed occurrence identity is a new decision even if an older row has the same disposition.
  A `failed` decision carries `code` (TC-4461), the transcription service's error code from the closed list in
  `MEETING_FAILURE_CODES` (any other value is `other`). The service's message text is never stored or shipped. The same
  code is kept on the occurrence and served as the status outcome's `failureCode`.
  `calendar_autojoin_connection` carries closed `state`, optional closed `code` and optional hash;
  it records committed state or error-code transitions. Unknown stored states, codes and dispositions
  map to `unknown`. No calendar title, email, URL, token or provider text ships.
  Vector caps sent/terminal decisions at 120/minute, outsider-influenced classifications at
  20/minute and each of the scan and tick/connection lanes at 30/minute. Calendar failures keep
  their 10/minute lane. These typed calendar events do not inflate `backend_diagnostic_summary.other_count`.
  The source and allowlist are in `backend/src/services/calendar-autojoin-log-events.ts` and
  `log-shipper/vector.yaml`.
  `calendar_autojoin_scan` adds tick-wide totals for `listed`, `eligible`, `skipped_not_confirmed`,
  `skipped_not_timed`, `skipped_no_meet_link`, `skipped_not_accepted`, `skipped_other`
  and `scan_complete` across tenants scanned. It includes events with no occurrence row,
  such as an untimed or non-Meet invitation. The classifier uses the worker's eligibility
  and Meet results; an unknown event shape falls into `skipped_other`. Aggregate counts
  ship on change, after five minutes or on every incomplete scan. The scan lane is
  capped at 30/minute separately from tick/connection. Scan records have no tenant
  identity or individual event title, ID, link, attendee or start time.
- **TrustBot read attempts (TC-4423).** Each owner-read attempt that settles ships one `trustbot_read_settled` record,
  and so does an attempt whose first audit write fails (the read is refused as `unavailable`). A settlement that is
  repeated for an attempt that has settled ships nothing. Fields: `read_area` (`meetings` or `feed_chats`),
  `read_tool` (the four meeting tools or `list_feed_cards`, `read_card`, `list_chats`, `read_chat`), `read_outcome`
  (`ok` for an approved read; `off`, `no_grant`, `not_owner`, `expired`, `revoked`, `budget`, `busy`, `not_found`,
  `unavailable` or `error` for a refused or failed one) and optional 12-hex `tenant_hash`, the same prefix of the
  keyed monthly account pseudonym the calendar events carry. Each value is chosen from a closed list in
  `backend/src/trustbot-reads/audit.ts` and any other value is `other`; the allowlist drops a record whose value is
  outside its list. The `read_` prefix keeps these fields apart from `outcome`, which is a closed list on
  another event. The owner DID, tool arguments, content, timing and error text are never fields. This record does not alter the stored audit rows
  or the owner's summary. Telegram reads are not audited and do not ship. Vector caps the lane at
  120/minute, and these records do not count toward `backend_diagnostic_summary.other_count`. The record is
  best effort: a failed log write never changes how a read ends.
- **Recording removals waiting for confirmation.** The backend writes one `transcriber_purge_summary` (`info`) line with
  whole numbers only; no address, recording id, reason text or hash is a field. A recording is counted once.
  `pending` are the recordings now waiting, and `refused_row_mismatch` + `refused_other` + `untried` always add up to it:
  each counts under how its latest try ended, or as `untried` when this process has not tried it yet.
  `same_as_last` is how many of them were also in the previous line; `-1` means this process has written none yet, which also
  marks a restart. `oldest_try_age_s` is the age of the least recent latest try, `-1` when none was tried.
  `gone` are the recordings confirmed gone since the previous line, and `left_unconfirmed` those that stopped waiting for any
  other reason. `unreadable` is how many addresses could not be read, plus one while the scan at start is unfinished or
  after it failed; above 0, `pending` can be too low. The set is unchanged when `same_as_last` equals `pending` and both
  `gone` and `left_unconfirmed` are 0. A line is written about a minute after start, once more when every waiting recording
  has been tried (within about an hour), then every hour while something waits or is unreadable, and once a day otherwise.
  It has its own Vector `throttle` of 10 per minute and does not count toward `backend_diagnostic_summary.other_count`.
  The counts come from the index reads the retry sweep makes anyway and never change when a removal is retried.
- **Request records (TC-2537).** The allowlist rebuilds each `tinychat_request` from these fields only:
  `request_id`, `method`, `route_template` (the record's `route`), `status`, `duration_ms` (0.1 ms), `stream`, `code`,
  `failure_cause` (`model` or `ours`), `failure_hop` and `upstream_status` (`upstream_failed` streams only: the failing hop, one of `http_status`, `aci_connect`, `stream_error_frame`, `stream_read` or `fetch_other`, and the upstream HTTP status when a response was received), `upstream_error` (failed meeting interpretation replies only: the provider's error `code`, else its `type`, when it matches `^[a-z0-9_.-]{1,40}$`, else `other`; never the message), `upstream_error_param` (the same rule applied to the provider's error `param`), `interpretation_ms` (agent turns whose meeting interpretation step ran: its elapsed milliseconds, 0 to 600000), `interp_ttfb_ms`, `interp_first_ms`, `interp_rsn_frames` and `interp_rsn_bytes` (`interpretation_timeout` and `upstream_incomplete` streams only, once the provider sent a body byte: milliseconds to the first body chunk and to the first content or tool-call frame, 0 to 600000, then the count, 0 to 1000000, and the UTF-8 byte total, 0 to 100000000, of reasoning deltas; never their text), `model` (agent chat and chat: the offered model id, else `other`; never the request value), `credits`, `account_hash`, plus `svc`, `event`, `level` (`error` for a 5xx, else `info`) and `ts`.
  `request_id_replaced`, `correlation_id` and any other key are dropped; a malformed `request_id` or `status` drops
  the record; a route that is not in the closed list (below) ships as `unmatched`, and an
  off-shape optional field is omitted. Bodies, prompts, replies, headers, keys, tokens, emails
  and IPs are never fields. To bound volume on the shared Better Stack allowance, at most 10 problem records
  (5xx, stream `error` or `aborted`) and 20 other records per minute ship; the rest are dropped (Vector `throttle`).
  TC-3031 narrows three fields. `route_template` is one of the templates in `backend/src/request-log-routes.ts`
  (every route the backend registers; each at most 96 characters) or `unmatched`. `credits` ships only as a bucket: `0`,
  `1-9`, `10-99`, `100-999` or `1000+`. `account_hash` is
  `hex(HMAC-SHA256(REQUEST_LOG_HMAC_KEY, "account\0" || UTC "YYYY-MM" of the record || "\0" || lowercase address))`,
  so one account's records join within a calendar month and not across months. The scheme and its test vectors are in
  `ops/logging/pseudonyms.md` in `tinycloud-dev`.
  `backend/src/__tests__/request-record.test.ts` sends a chat turn carrying each kind of sensitive value and checks
  the emitted record and, with `VECTOR_BIN`, what the real pipeline passes to the sink.
- **Agent chat credit checks (TC-3734).** Every agent chat turn that reaches the budget check ships one
  `agent_chat_budget_preflight` record, whatever `AGENT_CHAT_BUDGET_PREFLIGHT` is: `mode` (`log`, `enforce` or `off`),
  `would_block` (the remaining budget is known and under the per-turn minimum), `blocked` (`would_block` under
  `enforce`), `remaining_known`, `remaining_bucket` (`lt0`, `0-99`, `100-319`, `320-999`, `1000+` or `unknown`),
  `minimum`, `tier` (`free`, `plus` or `pro`), `source` (`ledger`, `local`, or `outage` when the ledger was
  unreadable and the local counter stood in), `unpriced` (`true` only when the turn's model had no catalog price and
  the fallback rates set `minimum`; absent otherwise), `account_hash` (the same keyed monthly pseudonym as above;
  omitted when no key is set) and `request_id` (the ID on that request's `tinychat_request` record), plus `svc`,
  `event`, `level` (`info`) and `ts`. It is emitted through the typed request sink beside the plain `[agent-chat] turn budget` line,
  which the log boundary reduces to a level inside a request. No address, message text or exact credit count is a
  field. It is not a 4xx or 5xx record, so the request caps do not apply; it has its own Vector `throttle` of 60 per
  minute, so read `would_block` as a ratio and `account_hash` as a lower bound of distinct accounts.
- **Settled agent chat turns (TC-3734).** Every settled agent chat turn ships one `agent_turn_settled` record:
  `raw_credits` (the unclamped credit cost of the turn, integer 0 to 10000000), `charged` (credits actually charged,
  integer 0 to 1000000), `window_kind` (`day` or `week`), `outcome` (`success`, `limit_stop`, `failed`, `timed_out` or
  `cancelled`) and, on the Eliza task path only, `started_attempts` (provider rounds started, 0 to 1000), plus `svc`,
  `event`, `level` (`info`) and `ts`. It carries no ID, account pseudonym, address, model or text. It goes through the
  typed request sink and has its own Vector `throttle` of 60 per minute, so read it as a sample of per-turn costs.
- **Storage and calendar diagnostics (TC-2546).** A `[storage-lane]` line projects exactly `svc`, `event`, `component`,
  `level`, `ts`, `op`, `priority` and `waited_ms`. The closed operations are `slow-wait` (warning: queued at least one
  second before starting, not evidence that the operation failed) and `wait-timeout` (error: the queued operation
  expired without starting). Priorities are `foreground` or `background`; wait values are integers from 0 to
  3,600,000 ms. Invalid lane lines are dropped; extra keys, including generic error fields, are not copied.
  The four calendar worker catches emit `backend_log_error`, component `calendar-autojoin`, with closed `phase`
  (`tick`, `tenant_reconcile`, `due_timer`, `dispatch_lag_status`), trusted `error_name` class and a closed normalized
  `code`. A service HTTP `status` is optional and restricted to integer 100–599; no-response status 0 is omitted.
  Unknown error names, provider codes and payloads never pass through: unknown codes receive a fixed class-specific
  fallback. No error message, account, KV key or value is emitted. Vector rebuilds the calendar record from those
  fields only. The request caps above remain unchanged; these diagnostics do not enter either request bucket.
  Native Vector tests exercise the sink-facing projection, hostile extras and the 10/20 request limits without
  contacting Better Stack. This diagnostic change does not alter lane concurrency, retry policy or history scans.
- **Diagnostic volume bound.** Lane samples, calendar samples and every remaining non-request event each have a
  global sustained rate of 10 records/60 seconds and a burst capacity of 10. Vector's GCRA throttle refills
  continuously; this is not a hard tumbling-window count. No `_unmatched` stream reaches the HTTP sink directly. Counting happens
  before sampling: one in-memory reduce group tracks the two lane operations, the four calendar phases and an
  `other_count`. It emits `backend_diagnostic_summary` at most once per 60 seconds, with those seven counters.
  Counters saturate at 1,000,000,000 and set `counts_saturated=true` rather than growing the record. Summaries are
  metadata-only and best effort; UDP/buffer loss, shutdown and process restart can lose counts. Idle windows emit
  no record. The request limits remain 10 problem plus 20 routine records per 60 seconds.
  Conservative encoded-record budgets, including framing, are 576 bytes/request, 224/lane, 320/calendar,
  512/other and 512/summary. For one continuously running shipper, the 43,200-minute rate allowance is
  `43,200 × (30×576 + 10×224 + 10×320 + 10×512 + 512) = 1,224,806,400` bytes; adding a conservative
  28,352-byte initial burst allowance gives at most 1,224,834,752 bytes per 30 days.
  Adding the current approximately 0.9 GB/month of account usage conservatively gives about 2.13 GB, below 3 GB.
  This includes the full new backend envelope rather than subtracting its old contribution. Caps reset on process
  restart (at most another 28,352-byte initial allowance per reset); replicas multiply this bound. These are
  application-payload budgets, not a guarantee about future traffic from other services or vendor billing changes.
- **`REQUEST_LOG_HMAC_KEY`.** Generated once (`openssl rand -hex 32`) and set as the `production-api` secret; it
  reaches only the backend's encrypted CVM env (step `env:`, env-file `printf`, Compose). It is never logged or
  shipped. Rotating it changes every `account_hash`, so records before and after a rotation no longer join; the
  hash also changes at each UTC month boundary.
- **Add or remove a route.** `backend/src/__tests__/request-log-routes.test.ts` reads the route registrations from
  the source and fails until `backend/src/request-log-routes.ts` lists the new template. Copy the list into the
  `route_template` enum in `ops/logging/fields.json` in `tinycloud-dev` (then byte-for-byte into
  `log-shipper/fields.json`) and into the `includes([...], route)` check in `log-shipper/vector.yaml` and its Compose copy;
  the same test checks all three. A route path the scanner cannot read as a literal fails the test.
- **Add an event or field.** (1) Add it to `tinychat-backend` in `ops/logging/fields.json` in `tinycloud-dev` and merge;
  (2) copy that file byte-for-byte to `log-shipper/fields.json`; (3) emit it in the `allowlist` transform in
  `log-shipper/vector.yaml` with a type/range check; (4) mirror the YAML into `docker-compose.phala.yml` (`$` → `$$`);
  (5) add a case to `log-shipper/vector.tests.yaml`. Native Vector fixtures and the sink-facing
  `request-record.test.ts` cases verify the emitted keys and rejection of private extras; CI also validates the pinned image.
- **Delivery is best effort.** UDP and the sink buffer can drop lines under load or while the shipper restarts.

## Playback diagnostics (TC-2857)

An opt-in log of how note audio plays on a device, for a user to export when playback sounds choppy. It is off by
default and works in release builds. To turn it on: Settings → tap the build line at the bottom seven times →
**Playback diagnostics** → switch on. Open the note, play it, then **Share log** (or **Copy log**). Turning the switch
off stops recording; **Clear** deletes the log. The log stays on the device (localStorage, the newest 5,000 entries)
until it is shared.

Each line is a JSON object with `t` (wall ms) and `m` (`performance.now()` ms). The first line is a header with the
build. Entries (`frontend/src/lib/audio/playbackDiagnostics.ts`):

- `audio_session`: iOS only (`AudioDiagnosticsPlugin.swift`). The session's category, mode, options, input and output
  ports, sample rate, IO buffer and output latency, thermal state, Low Power Mode and app state, as a snapshot when
  turned on and when a player starts playing, and on every route change (with its reason and previous route),
  interruption, media-services loss or reset, secondary-audio hint, thermal change and Low Power Mode change.
- `source`: what the player was given: `blob` with its size and type, `local_file` (the phone's copy), or a URL scheme.
  No path.
- `media`: each `<audio>` event (`play`, `playing`, `waiting`, `stalled`, `suspend`, `seeking`, `pause`, `ended`,
  `error`, …) with `currentTime`, `readyState`, `networkState`, `playbackRate`, `paused` and the buffered ranges.
- `clock`: on each `timeupdate`, the media time against the wall time since playback last started; a negative
  `driftMs` means the audio fell behind real time.
- `main_thread_block`: the web view's main thread was blocked for at least 100 ms while a note played.

Android records the web side only (`audio_session_unavailable`).
