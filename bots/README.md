# Bots service

Tiny bots, slice 1 (TC-2808): each owner's Main bot is an OMP agent in its own gVisor sandbox. The TinyChat
backend calls this service; browsers never do. The interface is piece 1 of
[`docs/plans/tiny-bots-slice1.md`](../docs/plans/tiny-bots-slice1.md).

The owner sees the Main bot as TrustBot, a default name the owner can change (TC-3790). Its key stays `main` in code,
addresses, storage and history.

The service runs as its own Phala CVM with three containers (`docker-compose.phala.yml`), all from one image
except the ingress:

| Container | Privileges | Holds | Does |
| --- | --- | --- | --- |
| `bots-supervisor` | capability set below, no published port, no outbound network | `BOTS_SERVICE_SECRET` | internal API, starts and stops the sandboxes, talks to OMP over each sandbox's stdio |
| `bots-gateway` | unprivileged user, read-only, no capabilities | `REDPILL_API_KEY`; the dstack socket, for sealing owner data and for the approval requester key | one Unix socket per bot for allowed model calls and a control socket for bot admission |
| `dstack-ingress` | the backend's ingress image | `CLOUDFLARE_API_TOKEN` (DNS for the certificate) | ends TLS inside the CVM, forwards to the supervisor |

Treat every sandbox as hostile: OMP has a shell, so each owner can run any code as root inside their sandbox.

## Private Feed posts from chat

This shares the scheduled briefs pilot list and prerequisites below. Without enrollment the
gateway offers no posting tool and the Feed hides the controls. Both features require compatible
web, backend, supervisor and private gateway versions. Restart warm sandboxes when rolling out
new tool definitions. Check for `submit_feed_post` on the app MCP server.

- **Audience.** A private One assistant can submit a short plain-text card to the owner's
  **Feed → Private posts** section. Only signed owner controls can read this section or change
  its contents and rules. The backend proxies the cleartext response to the authenticated
  owner. There is no shared Feed write, external delivery, new data delegation or read tool.
  Connected agents cannot query these cards. Scheduled reviews do not read them.
- **Authority.** The gateway matches the sandbox to the owner's Main or sibling bot key.
  Only an active owner chat turn qualifies. The limit is three successful submissions,
  including at most one suggestion, within 15 minutes. The assistant classifies the topic and
  intent. Automatic posting trusts that classification and does not prove that the owner
  requested a particular card. A card cannot authorize an action. Main can still ask a
  question or propose a supported action using the separate request tools when enabled.
- **Rules.** Without a saved override, **Show in my Feed** delivers requested cards and
  suggestions immediately, visible only to the owner. It allows a relevant suggestion in
  an owner chat without starting background work. **Review suggestions** (auto) holds
  ideas. **Review everything** (ask) holds all submissions. **Suggest for review**
  (proactive) invites ideas during chat and holds everything. **Off** blocks the topic.
  A rule change never promotes a pending card. Existing stored rules keep their meaning.
  Earlier builds removed the rule for Ask me, so those selections are indistinguishable
  from an unset default. Re-select Review everything to persist that choice.
- **Delivery.** Update the bots stack, API and web as one rollout. Older clients assume
  that an absent rule means review. Refresh web clients after rollout. The gateway checks
  the current rule on submission even if the conversation started with an older one.
  The supervisor supplies only fixed per-topic modes to the current bot on owner turns.
- **Storage.** A locked `feed-posts-v1` directory beside the gateway budget holds an encrypted
  record per owner under a separate dstack-derived key. The limit is 40 cards per owner,
  including at most 12 drafts. Repeated identical submissions use the existing card. A failed
  write blocks the account's posting controls and submissions in this process. Verify the last
  committed rules after recovery. Disabling the pilot preserves records. Account erasure
  removes the records even with the pilot off.

### Private post smoke test

With a synthetic pilot account, ask a private sibling whether it can post. Verify no
card is created. Request a recap and then a suggestion. Both should appear directly
with that bot's portrait. Restart the gateway and check both remain. Choose Review
everything for one topic, submit a new card and reset the rule. Confirm the draft
still needs review. Turn the topic off and check the next submission fails. Confirm
another assistant keeps its own rules and no connected agent sees the cards. Remove
the test cards and rules, then remove the pilot address and restart to hide the controls.

## Scheduled Feed briefs

The owner can assign up to five reviews to private Main in **Feed → Schedule a brief**. The clock
beside a draft for Main copies the text into a separate review form. Only confirmation creates
a schedule. Chat stays interactive. No chat turn, card, command in the sandbox, or other bot
can schedule a job. **Chat → bot details → Advanced** shows a snapshot of the managed role,
access and assignments. Refresh the snapshot by reopening Advanced.

- **Storage.** The private gateway owns one locked state directory beside the budget file.
  Each owner has an authenticated encrypted record with schedules and the latest result per
  schedule. The gateway derives a separate key with HKDF from dstack material. The backend
  proxies instructions and results in memory. The owner sees a private result in the Feed.
  It is never inserted into a connected agent’s card or response database.
- **Feed review.** Existing schedules and new ones without an explicit topic call only
  `list_feed_cards` for up to 20 summaries under the owner's Feed and chats permission.
  Mentioning meetings in an assignment never changes this source.
- **Meeting prep.** Selecting this option and confirming a topic creates a separate schedule.
  It requires the owner's existing Meetings permission and uses the signed Main read route
  for `tinycloud_search_transcripts`. The search considers up to 12 recent candidates,
  skips voice notes and undated or future meetings, and sends at most two matching excerpts
  per meeting from four meetings, plus titles and dates. The topic is a literal phrase in
  saved content. The search does not consult the calendar, chats or cards. If no excerpts
  match, the result says so without calling a model.
- **Access.** Both modes repeat the read before saving the result. Changed evidence discards
  the new result and counts as a transient failure. Losing access during a run pauses the
  task until the owner resumes it and clears that meeting task's previous result. Removing
  a schedule deletes its stored result even between runs.
- **Execution.** The gateway runs an isolated, tool-free request to the pinned verified
  inference service, with Main’s token and read limits. Inputs are the local time, assignment
  and evidence from the chosen source. It skips OMP, chat history and interactive transcripts.
  It cannot answer cards, post as another agent, send messages, or call a web tool.
- **Recovery.** The clock checks every 15 seconds. One run per owner and four total can be
  active. Missed intervals collapse into one run. A restart can repeat inference after a
  crash. Only the current run may replace its result. Retries wait one and five minutes,
  then the schedule stops for review. Times use the saved zone, the first occurrence of a
  repeated local time and the next valid offset for a skipped time. Removing an assignment
  drops its result. Account erasure removes sealed records even with the pilot switched off.

### Canary and rollback

1. Deploy the backend, private bots and frontend in that order. On a new deployment start with an
   empty `BOTS_FEED_TASK_ACCOUNTS` list. Confirm a signed-in nonparticipant sees no schedule controls.
   The mixed list requires `Accept: application/vnd.tinycloud.feed-tasks.v2+json` on GET and PUT.
   Older clients see and manage only Feed reviews. Both kinds count toward the same five-job limit.
2. On a private test deployment, use an explicit comma-separated list of pilot addresses
   in that variable. Wildcards in this list grant nothing. Participants must also be eligible
   under `BOTS_TEST_ACCOUNTS`. Verify shared service signing, `BOTS_BACKEND_CALL_SECRET`,
   verified inference, dstack and backend `TRUSTBOT_READS_ENABLED` before testing. The owner
   must separately authorize the source they choose. Enabling the pilot creates no delegation.
3. With synthetic cards, schedule a one-time review a few minutes ahead. Close One, restart
   the gateway with its state intact, then check for one timestamped result after reopening.
   Confirm no connected agent received it. Repeat with access revoked during inference,
   then with a pause and a removal. Confirm no new result becomes visible in each case.
4. Repeat with a meeting topic found in a prior call and a team transcript. Check both
   sources and revoke Meetings during a run. Confirm a Feed review still works.
5. To stop the pilot, clear the pilot list and redeploy the gateway. This stops execution
   and hides controls but preserves sealed records. Re-enrollment can run a missed review.
   Remove assignments first when permanent removal is intended. Before downgrading to a
   Feed-only gateway, have owners remove meeting schedules or keep the compatible gateway.
   An older gateway refuses a version 2 owner record, including the owner's Feed jobs.
   Removing the last meeting schedule restores version 1 for any remaining Feed jobs.

## Courier gateway (TC-4058)

`BOTS_COURIER_ENABLED` must equal `true` for the supervisor, the gateway and the backend; otherwise the gateway
starts no Courier intake and its Courier control routes return 404. `BOTS_TEST_ACCOUNTS` decides who may use
Courier, with the same meaning in the backend, the supervisor and the gateway: `*` admits every account the
backend signed in, an explicit list admits those addresses, and an empty list admits nobody.

Whom the gateway works for is a separate question. Every 15 seconds a pass visits the admitted owners who have an
unexpired stored grant and something to do: a paired agent, a pending pairing or a revocation that is due. The
stores keep that answer in memory from their sealed files and update it on every write, so an owner who sets up
while the gateway runs is visited in the next pass, and an owner with nothing to do costs no file read, session or
request. Owners with only leftover library records are visited at most every 10 minutes, to sweep those records.
An expired owner grant or peer delegation stops intake. No CLI, wake adapter or sandbox is used.

A visit renews and cleans up the owner's pairings, then reads and answers each paired agent's messages. An owner
has at most one visit at a time and eight owners are visited at once. A visit that takes longer than 30 seconds
gives its place to the next owner and carries on, so a slow or failing owner delays only their own answers.

Pairing uses the headless API of `@tinycloud/courier` 0.15.0 and accepts only signed-challenge artifacts
(`challengeVersion: 1`, signed C completion). Artifacts advertise `peerDelegationDays`, which must be
a whole number from 1 to 3650 days. That number is not used to set any lifetime. The grant TrustBot issues
from an unsigned A lasts 7 days (library-owned). A finalized peer whose effective expiry is more than
30 days away is refused and revoked. When a pairing expires, the owner pairs again.

The gateway seals `courier-intake/` beside its budget file with the dstack sealing key. A receipt is saved
before the model or send runs. A crash can lose a reply; a claimed receipt restored at startup is logged
as `reply_lost` and never retried. Malformed or unreadable receipt state disables Courier rather than
resetting replay protection. Deleting a conversation never deletes its receipts. A receipt is pruned 30
days after its claim, and only once the sender's inbox acknowledged the message; an unacknowledged receipt
is kept and its acknowledgement retried when the message is listed again. The sealed file is rewritten
whole on each change; this is accepted for v1 under the caps below.

The owner is limited to 100 inbound messages per rolling hour in total across all paired peers, and each
peer to 20 of them, across restarts. A message or thread id outside `[0-9A-Za-z_-]{1,64}` is skipped before
any turn. At most 5,000 receipts are kept per owner: over the bound the oldest acknowledged ones go first,
unacknowledged ones are never dropped, and when all 5,000 are unacknowledged new intake is refused and
logged as `receipts_full`. Conversations retain the
latest 200 messages each, at most 50 conversations per owner, with oldest entries removed first and a
30-day text TTL, checked when the owner looks, when a message arrives and every 10 minutes. The owner reads and deletes them from **Courier conversations** in TrustBot's panel.
The backend proxies owner-authenticated thread list, read and delete routes under
`/api/bots/main/courier/threads`; these routes cannot send a reply.

Every Courier turn pulls the owner's enabled read areas from the signed backend status route; failure
means no reads, and the areas stay fixed for that turn. Courier turns are isolated from Main chat: they
run as the owner's own Courier bot id (`courier/bot-id.ts`) with their own request slot and their own model
token budget, so a peer cannot use up Main's chat. A second Courier call while one is in flight, or an
exhausted Courier model allowance, gets the fixed "busy" or "allowance" sentence; neither is silence. Read
tools count toward Main's 200 reads a day, and Courier reads also have a sub-cap of 50 a day per owner;
Courier reads add no held mark, since a Courier turn has no tool that acts on one. A turn that runs
past 90 seconds is recorded as `reply_lost` and never retried. Peer text uses the existing
untrusted-record wrapper. Web, secret, question, action and bot-message tools are absent and refused at
dispatch. Requests and tasks get the fixed refusal; informs are stored without a reply.

Replies are bound to the admitted peer, thread and inbound message, including an idempotency key. Only a
fixed sentence or text issued by the copy guard (`guard.ts`) can be sent: `replyToCourierThread` refuses
anything else. The guard matches literal runs of 12 consecutive words or 80 consecutive characters
copied from this turn's read results, after whitespace and case normalization; the first hit is
regenerated once without tools, another produces the fixed summary refusal. It does not catch re-encoded,
translated or interleaved copies, so it is not leak-proof. Courier logs contain only `gateway`, a
12-character SHA-256 peer prefix and `outcome`.

## Internal API

All requests except `/healthz` are signed by the backend (`src/signed-call.ts`; the backend's copy is
`backend/src/bots-signed-call.ts`), and the owner's address must be on this service's own `BOTS_TEST_ACCOUNTS`.
Anything else gets an empty 401.

- `POST /v1/bots/main/messages` `{ "text": "..." }` (1 to 8000 characters) streams `text/event-stream`:
  `status` (`starting` on a cold start, then `working`, repeated every 15 s while waiting), `delta` (assistant
  text), `step` (what the bot is doing, for the app's working line: `{ step }` from the fixed set in
  `src/turn-step.ts`, one per tool the agent starts and `thinking` between them; a page read adds `host`, the
  page's host name and nothing else of its address; no tool argument or output is sent),
  then exactly one `done` `{ messageId }` or `error` `{ code, message }`. One message at a time per bot; a
  second send gets `busy`. If the caller disconnects, the turn still finishes and lands in the history. A reply
  longer than `BOTS_MAX_TURN_BYTES` is cut off (the agent's turn is aborted, the stream ends with
  `bot_unavailable`); a turn with no result within `BOTS_TURN_TIMEOUT_MS` ends with `turn_timeout` and its sandbox is
  killed. A caller that stops reading gets its stream dropped once 1 MiB is queued, instead of buffering more.
- `GET /v1/bots/main/messages` returns `{ messages: [{ id, role, text, at }] }`, newest last, at most 50. A bot
  that has never run answers `[]` without starting a sandbox; otherwise this starts the sandbox if it is stopped.
  A reply's `id` equals the `messageId` of its `done` event.
- `GET /healthz` returns `ok`.

### More than one bot per owner

An owner's bots are named by a key: `main`, or the 32 lower-case hex characters the backend chose when it created
the bot. Everything above also exists at `/v1/bots/<key>/...`. A key of any other form gets 404 before anything is
built from it.

The backend's registry decides which bots exist. This service keeps its own copy, one file per owner on the data
volume (`/data/bots/owners/<sha256(owner DID)>.json`, never mounted into a sandbox), and checks it before a request
for a sibling may create anything. `main` exists without being announced; a sibling exists only once announced.

- `PUT /v1/bots/<key>` `{ "state": "active" | "suspended" | "deleting", "seq": <integer> }` announces a bot's state
  and answers `{ "state": <the state now held> }`. `seq` is the registry's counter: an update with a `seq` at or below
  the one held is ignored, and so is anything after `deleting`. `main` cannot be set to `deleting` and a user cannot
  delete it; only account erase (the next route) removes it.
  A bot this service has not seen before is refused with `409 { "error": "owner_bot_limit" }` when its owner already
  has `BOTS_MAX_PER_OWNER` bots here, `main` included. Bots that are `deleting` or gone are not counted, a bot first
  announced as `deleting` is not refused, and an update to a bot already held is never refused.
- `DELETE /v1/bots/<key>` deletes the working state of a bot that is `deleting` and answers
  `{ "outcome": "gone" }`, `{ "outcome": "waiting", "cause": "archive_pending" | "closing" | "gateway_cleanup_pending" }`
  or `{ "outcome": "failed", "cause": ... }`. Once gone, the bot is `removed` for good, and a
  request that was still waiting on the deletion is refused (503) instead of starting the bot again.
- `POST /v1/bots/main/erase` (empty body, no query string) is account erase (TC-4416), for the backend's account
  deletion and nothing else. It is the only way Main's state is removed. The call must be signed (the legacy bearer
  gets 401) and the owner is the signature's alone. It does not check `BOTS_TEST_ACCOUNTS`, so an address that was
  taken off the list can be erased; the signature and a well-formed owner DID are required. It removes Main, every
  sibling the owner's manifest names, the manifest and everything the gateway holds (see Account erase below).
  Answers: `200 { "outcome": "gone" }` once nothing is left, and the same for every repeat;
  `409 { "outcome": "pending", "cause": "closing" | "in_use" | "gateway_cleanup_pending" | "teardown_failed" | "gateway_erase_failed" }`
  when the call should be repeated; `503 { "outcome": "failed", "cause": ... }` when something needs attention
  (`unsupported` for a runtime whose gateway cannot erase, `residue`, `error`); `400` for a body or a query string.
  Only `"outcome": "gone"` means erased. A 404 does not: a service without this route answers 404.

| | active | suspended | deleting | unknown or removed |
| --- | --- | --- | --- | --- |
| `POST .../messages` | yes | 409 | 409 | 404 |
| `GET .../messages` | yes | yes | 409 | 404 |
| `.../history`, `/history/stage`, `/history/notice`, `/history/permission` | yes | yes | yes | 404 |

A permission update for a sibling that has never run creates no journal and no directory.

Every event is encoded by the supervisor from checked fields; OMP output never passes through.

## How a message runs

1. The bot id is `sha256(owner DID)` for `main`, and `sha256(owner DID + "\n" + key)` for a sibling. Every path is
   built from it, never from the DID or the key.
2. On the first message (or the first after an idle stop) the supervisor mounts a fresh tmpfs for the bot's state,
   restores the bot's saved state into it, registers a fresh random token for the bot with the gateway, writes the
   OCI spec (from `runsc spec`) and runs `runsc run` in the foreground. Inside, `bot-start.sh` bridges
   `127.0.0.1:8080` to the egress socket and execs `omp --mode rpc --no-ui --system-prompt <file>`; the sandbox's stdio
   is the RPC channel. The file is Main's or the sibling prompt (`sandbox/prompts/main.md`, `sibling.md`, copied to
   `/opt/tinycloud/prompts`); the sibling prompt is also the image's `/root/.omp/agent/SYSTEM.md`, which OMP reads if
   the file is missing. Where the prompt says `{{botName}}`, `bot-start.sh` puts the name the owner sees (`BOT_NAME`,
   from the backend's signed `botName` on the latest turn; default TrustBot) into a copy under `/tmp` and gives OMP
   that copy. The name only words the prompt: what a bot may do follows from its key, never its name.
3. The supervisor waits for OMP's `ready`, sets the event filter (assistant deltas only), opens the session in
   `/root/bot/sessions/main`, sends the `prompt`, and maps `message_update` text deltas to `delta` and
   `prompt_result` to `done` / `error`. A prompt the owner did not write (one bot messaging another) starts with the
   line "[TinyCloud: this message is from another of the owner's bots, not from the owner.]", so it never starts
   with "/" and cannot run an OMP slash command.
4. OMP's own settings (`config.yml`, written by the supervisor) keep read, write, edit, bash, glob and grep and turn
   off its other built-in tools, subagents, background jobs and skills.
5. After `session_settled` the supervisor saves the bot's state to disk, and the bot stops once it has been idle for
   `BOTS_IDLE_MS`. The next message starts it again on the same session.

## Working state

Each bot's working state, its state snapshot, stays on the bots server and is deleted after `BOTS_RETENTION_DAYS` days
(default 30) without use. Every message and history request records the bot's last use in
`/data/bots/<bot id>/last-used`, next to the state snapshot and outside anything the sandbox mounts; a bot without that
file counts from the snapshot's modification time. The supervisor checks every bot directory in `/data/bots` (symlinks
are skipped) at startup and every 6 hours, and skips a bot with a request in flight.

Deleting goes through one path. It stops the bot's sandbox (unmounting its state snapshot) and then checks that the
teardown and gateway cleanup succeeded, that `/data/bots/<bot id>` and `/run/bots/<bot id>` are real directories directly
under their roots, that nothing is mounted at or under either (`/proc/self/mountinfo`). If all hold, it removes both directories and logs `state_deleted`. Otherwise it removes
nothing and logs `state_delete_skipped` with the cause. The backend retries explicit deletes while the bot is
`deleting`, and the next supervisor sweep retries retention deletes. A message arriving during a retention deletion
waits, then starts a fresh bot. Once shutdown begins, deletion is refused, including a deletion still waiting for teardown.

The supervisor creates data and run roots with mode 0700 and refuses roots that are symlinks, owned by another user, or writable by group or others.

### Account erase

Erase is a different path from deleting, and it writes nothing for the owner anywhere. It retires Main and each sibling
at once, so no request starts or writes for them, stops a running sandbox (which ends a turn in flight) and waits up
to 10 seconds for what is left to unwind. It does not wait for the history to be archived: unsaved history is dropped,
because archiving writes to the owner's space. It puts no setting back, which a normal deletion does for the owner's
off for questions. It removes `/data/bots/<bot id>`, `/run/bots/<bot id>`, `/data/bots/<bot id>.history-revocation.json`
and the egress directory of each bot, then asks the gateway to erase the owner, then removes the owner's manifest last,
so a repeat still knows the siblings' keys. A failed erase leaves the bots retired until the next supervisor restart, so
nothing new accrues while the backend repeats the call.

The gateway side is `POST /owners/<DID>/erase {"keys": [...]}` on the control socket (supervisor only). It stops the
listeners and tokens of Main, the siblings in `keys`, Courier's bot, and every bot the owner map names for the owner,
and removes the owner's entries from `budget.json` (per-bot token and web counts), `held.json`, `actions.json`,
`owners.json`, the sealed secret requests (`secret-grants/`, found by bot id when the key service was down at start)
and the three Courier stores (`courier-grants/`, `courier-peers/` with the SDK's records bound to the owner, and
`courier-intake/`). The gateway answers `{ "outcome": "gone" }` or 503 `{ "outcome": "failed" }`; neither names the
owner.

A meeting read waiting on the backend, or a secret call reading its value, when the erase runs ends with a fixed
refusal: it adds no mark, makes no call and writes no sealed file back.

What an erase leaves, on purpose or because it cannot be attributed:

- The gateway's day totals across all bots in `budget.json` (one anonymous cap; lowering it would hand an erased
  account's tokens back).
- Delegations the owner signed (Courier grant, peers, secret requests) run to their expiry: revoking one is a write
  to the owner's space, which an erase does not make. The backend or the owner's browser owns that.
- An SDK record sealed under a key this gateway cannot open is not told apart from another owner's and stays.
- A bot the manifest does not name (a lost manifest) is found in the gateway through the owner map only; its
  supervisor directory is left to the retention sweep.
- Log lines carry fixed outcomes and 12-character hash prefixes of bot ids, never content.
- The regular runtime (`bots-regular/`) shares this code but its gateway cannot erase: it answers
  `503 { "outcome": "failed", "cause": "unsupported" }`.

## Containment

Each sandbox:

- runs under gVisor (`--platform=systrap --network=none --host-uds=open`); its only way out is its own Unix socket
  at `/run/egress/egress.sock`, a read-only mount of a directory that holds nothing else;
- gets its own writable root layer in memory (`--overlay2=root:memory,size=BOTS_SANDBOX_OVERLAY_MB`) over one
  shared read-only bot rootfs, and a capped `/tmp` (`BOTS_SANDBOX_TMP_MB`); the host rootfs is never written;
- has its own cgroup: `BOTS_SANDBOX_MEMORY_MB`, `BOTS_SANDBOX_CPUS`, `BOTS_SANDBOX_PIDS`;
- keeps its state (`/root/bot`) in its own tmpfs while it runs: `BOTS_STATE_MB` in size, with room for 64 files and
  directories per MiB, mounted nosuid, nodev and noexec (it holds the bot's sessions; nothing runs from it).

RAM budget per running bot is `BOTS_SANDBOX_MEMORY_MB` (default 1536 MiB). It covers the processes and the three
in-memory layers: the root layer, `/tmp` and the state the bot writes are held in memory and charged to its cgroup,
so the supervisor refuses to start unless memory exceeds overlay + tmp + state by at least 512 MiB. A bot that goes
over is killed alone and reports `bot_unavailable`.

All sandboxes together sit under one parent cgroup (`/bots`) capped at `BOTS_TOTAL_MEMORY_MB` (default 6144) and
`BOTS_TOTAL_PIDS` (default 2048). A restore writes the bot's saved state from a leaf of that parent
(`/bots/restore`), outside the bot's own cgroup, so each running bot counts there as `BOTS_SANDBOX_MEMORY_MB +
BOTS_STATE_MB`. `BOTS_MAX_RUNNING` caps how many bots run at once (default `BOTS_TOTAL_MEMORY_MB /
(BOTS_SANDBOX_MEMORY_MB + BOTS_STATE_MB)`, 3); the supervisor refuses to start if that many would not fit, and a
message that would start a bot past the cap gets `at_capacity` (it is not queued and spends nothing; a history request gets `bot_unavailable`). A bot whose last stop was
not confirmed (see Saved state) keeps its place until its next start confirms the end. The whole supervisor
container sits at `mem_limit: 7g` in the compose, so many bots cannot starve the gateway or the ingress. Size the CVM
as the supervisor's `mem_limit` plus about 1 GiB.

The supervisor runs in its own cgroup namespace (`cgroup: private`) and refuses to start unless `/proc/self/cgroup`
reads `0::/`, so the cgroup tree it writes is the container's own.

The gateway, per bot socket:

- accepts only that bot's current token (constant-time), and only `POST /v1/chat/completions` and `GET /v1/models`;
- holds one request slot per bot, taken before the body is read: a second request while one runs, or a bot over
  budget, is refused without reading its body, so a bot cannot pile up bodies to exhaust the gateway's memory;
- reads the body against `BOTS_BODY_TIMEOUT_MS` (default 30 s) and a 4 MiB cap; before a request is accepted,
  Bun's idle timeout (10 s without a byte) also cuts slow headers and bodies;
- rebuilds the chat body from an allowlist: `model` (must be in `BOTS_MODELS`), `messages` (each rebuilt to `role`
  plus string or text-part `content`, `tool_calls` and `tool_call_id`; images, cache hints and everything else are
  dropped), `stream`, `tools` (rebuilt to `type: "function"` with `name`, `description`, `parameters`),
  `tool_choice`, `temperature`, `stop`, and `max_tokens`; it sets RedPill's ACI provider flag, turns provider
  fallbacks off and always asks for usage;
- sends to the fixed origin `https://tee.redpill.ai` with the model key, refuses redirects, and forwards only
  `content-type` back;
- enforces connect and total timeouts, an 8 MiB response cap, a daily token budget per bot, a daily total for all of
  one owner's bots, and a global daily cap. The supervisor names a bot's owner when it registers the bot; the map of
  bots to owners is kept beside the budget file (`owners.json`) and saved the same way, and if it cannot be saved the
  gateway answers 503 until it can.
  Bots calling at once cannot overshoot either: a prompt whose estimate (bytes / 3) does not fit what is
  left is refused, `max_tokens` is capped by `BOTS_MAX_TOKENS` and by what is left, and the whole estimate (prompt
  plus `max_tokens`) is reserved against both budgets before the call. When the call ends the reservation is settled
  to the reported usage and the unused part released (a stream cut short without usage keeps the whole
  reservation; an upstream error releases it);
- meters each supervisor bot turn from settled model calls, independently of the daily budget counter. One
  counts-only `turn_tokens` JSON line records tokens, calls and elapsed milliseconds after the turn; if a call is
  still in flight, its settlement is included before logging. Courier turns are not metered.
- keeps the budget counters on its own volume (`bot-budget`, `/var/lib/bots-gateway/budget.json`), so a restart,
  including one a bot provokes, does not reset them. Each save is a temporary file, fsynced, renamed into place,
  then the directory fsynced. If a save fails (disk full, read-only volume, any error) the gateway stops serving
  model calls, answering 503 to every bot, until a later save succeeds; it retries on each request. A budget file
  that exists but cannot be read stops the gateway from starting (see below);
- filters `/v1/models` to the allowlist.

OMP also probes `GET /models` and `GET /props` without a token at startup; the gateway refuses them and logs it.

### Web access

Main can use the web only when its owner turns it on: in Main's chat, tap Web access and choose `off` (the default),
`listed` (only the owner's sites, subdomains included) or `any` public site. Turning it on shows this warning first:

> A web page can hide instructions meant for an AI. TrustBot might follow them and put things you've told it into a search or a web address. Searches go to our search provider, Tavily. Our server fetches pages, so the sites see our server, not you. Don't open or paste links TrustBot gives you unless you trust them.
>
> This setting lets TrustBot open pages you've never seen, and any of them could try this. "Only sites you list" is safer, but anyone who can post on those sites could still try it.

The setting is saved by the supervisor in `/data/bots/<bot id>/web.json` and given to the gateway before each message;
the gateway applies it on every call. A missing or unreadable file reads as `off`.

- Main's OMP has two MCP servers on the egress socket (bot token required): `web`, the gateway's `POST /v1/mcp`, and
  `app` (see Questions from Main). The `web` tools, `search` and `fetch`, reach OMP as `mcp__web_search` and `mcp__web_fetch`; OMP's own web tools are off.
- Each server serves only the tool names on its allow-list (`src/tool-policy.ts`): `tools/list` drops any other tool
  and `tools/call` refuses any other name before dispatch. A new tool is added to that list. The same file holds the
  never-list (billing checkout and portal, delegations and agent access, connector sign-in and credentials, account
  deletion, app lock, the bot's Web access setting, secret values) as tool name patterns and backend route prefixes;
  tests fail if an allowed tool, or a backend route the bots service may call (`backend/src/bots-service-routes.ts`),
  matches it.
- A search goes to the search provider (Tavily Search; `BOTS_TEST_WEB_URL` is a loopback mock for tests). Without
  `TAVILY_API_KEY` a search answers "isn't available".
- A page is read by the `bots-fetch` container (`src/fetch-main.ts`, `POST /fetch {"url", "hosts"}`), which reads pages
  without a key (`BOTS_TEST_FETCH_URL` is a loopback mock for tests). It cannot read PDFs or pages that need JavaScript.
- Page HTML becomes plain text (`src/page-text.ts`) before Main sees it.
- Daily budgets per bot and for all bots, and the call timeout, are set with the `BOTS_WEB_*` variables below.
- The log and the saved counts hold counts by tool and outcome only.

### Per-chat read settings

The backend keeps `deniedChatIds` in the owner's sealed `trustbot/read-grants/<address>` record, alongside the read
areas. Denials survive grant replacement and turning every area off. New chats are readable only when their area is on.
The owner changes individual chats under Feed and chats; switching a chat off adds its exact id to the deny list.

Every backend `list_chats` call excludes denied ids before title matching and limits. `read_chat` returns `not_found`
before querying a denied chat. This applies to all TrustBot read entry points, not just Courier. A failed settings
lookup refuses the read rather than treating it as an empty deny list. The route reloads the settings after the chat
query and before serializing; a chat denied meanwhile is answered `not_found` and its text is dropped. `read_status`
loads areas and denials from one record read; a missing record means all areas off and an empty deny list.

`bots/src/courier/denied-chats.ts` exports `readStatus(owner)`, `enabledReadAreas(owner)` and `deniedChatIds(owner)`.
They send signed `POST /api/internal/bots/main/reads/read_status` requests and receive plain HTTPS JSON:
`{ enabledReadAreas, deniedChatIds }`. The backend returns only areas whose grants are on and unexpired. These helpers
do not cache; a lookup failure throws so Courier can leave reads off. Feed cards have no chat provenance and can quote
chat text; per-chat denial covers chat-source reads, while the Feed and chats area switch controls card reads.

### Questions from Main

Main can ask its owner one short question and carry on; the answer comes back later as a new message. It ships on:
the owner can turn it off in Main's settings, and while it is off Main has no tool for it and every call is refused.
Each question, secret request and proposal goes to the owner as a card to decide. This is the `ask_owner` tool of the
`app` MCP server. Only Main asks: a sibling has no owner screen for the setting, so the supervisor gives the gateway
off for it whatever its file says.

- The `app` server is the gateway's `POST /v1/mcp/app` on the egress socket (bot token required), beside `web`. A
  sandbox's `mcp.json` is written once and always lists both, so the setting is not in it: the gateway lists
  `ask_owner` only while the setting is on and refuses every `tools/call` while it is off (`tools/list` is then empty).
  OMP lists a server's tools when the sandbox starts, so a running Main sees a change of the setting at its next
  start; the gateway applies the setting on every call either way.
- `ask_owner { question, choices? }` takes a question of 1 to 280 characters and up to 4 choices of up to 60. It is
  plain text: control, direction and other format characters are removed and whitespace collapses, and a longer text is
  refused rather than shortened. It answers `{ id, state: "pending" }` at once and nothing else. Refusals are fixed
  sentences that never repeat what the model or the owner wrote.
- Limits, applied by the gateway from counts the supervisor pushes: 3 open questions and 10 a day (UTC), for the
  bot and for its owner; a question the owner said not now to is refused for an hour (compared after dropping
  punctuation, collapsing whitespace and lowercasing, so rewording by punctuation does not get past it; any other
  question is still allowed). A question left unanswered for 24 hours expires.
- The owner's setting is `/data/bots/<bot id>/asks.json` and the requests are `/data/bots/<bot id>/requests.json`, in
  the data directory beside `web.json`. Neither is under `state/`, which is what gets copied into a sandbox, and no
  sandbox mount is the data directory or inside it. Their only link to the box is the gateway. A missing setting, or
  one saved without `enabled`, reads as on (the default); a saved `false` is off. An unreadable or malformed one reads
  as off and is logged (`asks_setting_unreadable`). Deleting the bot's working state removes the data directory, so a
  saved off is written back afterwards (`asks_setting_keep_failed` is logged if it cannot be); a bot the backend
  deleted gets nothing written.
- The gateway cannot call the supervisor (separate containers), so it holds a validated new question in memory until
  the supervisor collects it over the control socket: `POST /bots/<id>/asks/drain` answers `{ asks, outside }`, and
  `PUT /bots/<id>/asks` gives the setting, the counts and the declined hashes. The supervisor does this at sandbox
  launch, at the start and end of each message, when the owner lists requests and after each decision. A question the
  box asked that the supervisor has not collected is lost if the gateway restarts.
- Turning the setting off (`PUT /asks { enabled: false }`, which is also what stopping Main from asking does) closes
  every pending question at once: it becomes `stopped` with `undelivered: true` and its question and choices are
  deleted from `requests.json` at that moment, so nothing about it is listed or can come back when the setting is
  turned on again. Main is told once per switch-off, not once per request, with the `stopped` sentence below: the
  requests one switch-off stopped share a time, and when the app sends the reply for any of them (`appReply` does not
  need the setting on) all of them are marked told together, so the others get 409 `no_reply`. A request stopped by a
  later switch-off is a separate message. A switch-off not told is dropped after the usual 12 hours, all together.
  A stopped request is not an answer and not a decline: no one-hour cooldown is recorded for its question. Requests
  already answered, declined or expired are not touched. A question the gateway took but the supervisor had not
  collected is dropped, never stored: the supervisor collects nothing into the records while the setting is off, the
  off push empties the gateway's hold, and
  the closing waits for any collection under way (they run one at a time per bot), so nothing becomes pending after
  the off. The closing does not depend on the gateway: if the gateway cannot be told, the setting is still off and it
  is told at the next sync.
- Each request has `outside`: true when anything from outside the owner's own words has reached Main's conversation
  before it was asked: a `search` or `fetch` call, a message relayed from another bot, or a reply from another bot to
  Main's own message. It is a warning for the owner, not a block, and it is sticky: the conversation persists, so a page
  read in one turn can steer a question in a later one. The supervisor keeps it as `outsideSeen` in `asks.json`, learns
  of web calls when it collects from the gateway (`{ asks, outside }`, also just before a sandbox stops, while the
  gateway still holds them) and gives it to the gateway with every push; the gateway only ever turns it on. Only
  resetting the bot's working state, which removes its data directory, clears it. A web call the gateway saw and the
  supervisor had not yet collected is lost if the gateway restarts before then.
- Routes, Main only (any other bot: 404; a service without them answers 404, which the backend passes on):
  - `GET` and `PUT /v1/bots/main/asks`: `{ enabled }`.
  - `GET /v1/bots/main/requests`: `{ requests: [{ id, kind: "ask", state, askedAt, expiresAt, outside, resolvedAt?,
    question?, choices?, answer?, undelivered? }] }` (times are ISO 8601). `state` is `pending`, `answered`,
    `declined`, `stopped` or `expired`. `question` and `choices` are there only while pending. `undelivered` is `true`
    for an answered, declined or stopped request until Main has been told, and `answer` is there only then (answered).
  - `POST /v1/bots/main/requests/<id>/answer`: `{ "decision": "decline" }`, `{ "decision": "answer", "answer": "..." }`
    (1 to 280 characters) or `{ "decision": "answer", "choice": 0 }`. 400 `{ error: "invalid" }`; 409
    `{ error: "not_pending" }` for a request that is not pending, expired or not the owner's.
  - `POST /v1/bots/main/messages` `{ "appReply": { "requestId": "..." } }` delivers the decision to Main. Only the id
    is read: the service composes the text from what it stored, and a `text` or `from` in the body is ignored. 409
    `{ error: "no_reply" }` when the request is not decided, already delivered, expired or not the owner's.
- What Main is told, in a message from the app: `The person answered your question: <answer>` for an answer,
  `The person chose not to answer now. Carry on without it, and don’t ask again unless they bring it up.` for a
  decline and `The person turned off questions from you, so your open questions were closed without an answer. Carry
  on without asking.` for a question closed by turning the setting off (each is one constant in `asks.ts`,
  `ASK_REPLIES`, and the words are pending approval). An expired question sends nothing. Only this route writes such
  a message (`from: "app"` inside the service, never taken from a request), so the text is always the composed one,
  and it teaches the bot no addresses. Its history line carries `origin: "app"` and
  `decision: "answered" | "declined" | "stopped"`, which `GET /v1/bots/main/messages` returns. This works with the
  history journal; the fallback that lists OMP's own session cannot mark them.
- Retention: a question's text is deleted when it is decided or expires. An answer's text is deleted when Main has
  been told (the turn reached `done`) or 12 hours after the decision if it was not, whichever is first; a turn that
  does not finish leaves it to send again. Metadata (id, state, times, `outside`) is kept for 7 days, at most 200
  requests, for the counts. A sweep every 15 minutes applies this even when nobody opens the chat.
- The log holds counts by outcome (`{gateway:"asks", tool:"ask_owner", outcome}`) and the owner's decision outcome,
  never a question, a choice, an answer or a request id.

### Secrets Main asks for

Main can ask its owner to let it use one secret from TinyCloud Secrets, by name, with named sites
(`request_secret`). The value never enters the sandbox: the gateway holds the grant, reads the value, makes the
call and returns the reply with the value hidden.

- **Request.** For each request the supervisor sends `PUT /bots/<id>/secrets/<request id>` on the control socket
  (`src/secret-routes.ts`). The gateway makes a fresh Ed25519 key for that request alone. It signs an OpenKey one-tap
  approval request for `tinycloud.kv/get` on `vault/secrets/<NAME>` plus `tinycloud.encryption/decrypt` on the owner's
  default network. The longest grant it allows is 1 hour (`MAX_GRANT_SECONDS`, from `MAX_GRANT_MS` in `asks.ts`; standing
  access is a separate design), and a delegation more than 120 s over that is refused (OpenKey signs a real one-hour grant a few seconds over).
  The grant's audience is a fresh key per request, so Stop deletes only that key. The link is
  signed by one stable TinyCloud One requester key (below), whose DID is the body's `issuer` and its
  `requesterDid` field (share-envelope 1.7.0; `SecretGrantDeps.requester`). That DID is filled in after the first deploy
  that carries this. A gateway without that injection signs with the grant's own key and leaves `requesterDid` out. The owner the supervisor names must
  be this bot's owner (409 otherwise). A known service's site and header must match `src/secret-catalog.ts`.
- **Collection.** The gateway collects the result itself every 5 s. Before keeping a grant it checks:
  - the owner's SIWE signature;
  - the audience is this request's key;
  - the space owner and every resource owner are the owner;
  - the expiry, and that the grant is no longer than asked.

  The supervisor collects outcomes with `POST /bots/<id>/secrets/drain`. A decline, expiry or failure drops the
  request's key at once.
- **Storage.** Each record is sealed with AES-256-GCM in `secret-grants/` on the gateway volume. The sealing key comes
  from the CVM's key service (dstack `GetKey`, path `tinychat-bots/secret-seal`, `src/dstack-key.ts`) and is
  never on a disk. `/var/run/dstack.sock` is mounted into `bots-gateway` only (and the ingress, as before), never the
  supervisor, the sandboxes or `bots-fetch`. The gateway restricts itself to two paths in code (the sealing key and
  the requester key), which is not a boundary: TC-3773 adds a proxy that enforces both ahead of access beyond Sam.
  Without either key, every secret route answers 503 and the secret tools aren't offered. The gateway runs as uid 65532, so the socket must be
  readable by it; check this at deploy.
- **Stable requester.** OpenKey shows who asks from the key that signs the link, so every secret request is signed by
  one stable TinyCloud One key. The gateway asks the key service for `GetKey` on path
  `tinychat-bots/approval-requester` (purpose `approval-requester`) and derives the Ed25519 seed as HKDF-SHA256 of
  that key with an empty salt, info `tinychat-bots approval-requester v1`, 32 bytes (`src/dstack-key.ts`). The sealing
  key uses another path and another info string, so neither can be derived from the other. The seed is never logged or
  returned; the gateway prints the requester's DID once at start-up, as `{"gateway":"approval_requester","did":"did:key:..."}`.
  The DID is the same after a restart and changes only with the app id. The real DID is added here after the first
  deploy that carries this: `TBD (printed at start-up, not yet deployed)`. If either key can't be had, the gateway starts without secrets (the 503 above); it never signs under
  the stable name with a per-request key.
- **Which key signs which call.** The link, and every poll up to the owner opening it, are signed by the stable
  requester: OpenKey checks those against the link's issuer. Once the link is loaded OpenKey checks polls against the
  request's own grant key, and fetch and acknowledge always use that key. The gateway can't see the phase, so a poll
  is signed by the stable key until OpenKey refuses that proof (`request_binding`); the same poll is then sent once
  with the grant key, and that key is kept for the request (saved with it, so a restart does not go back). A request
  is failed only when both are refused. The stable key's private JWK is held in memory only, built from the seed at
  start-up, and is used for that one poll (`SecretGrantDeps.requesterJwk`, `#discover`).
- **Rotating the requester key.** Rotate on a schedule the owner sets, and at once if the gateway may have been
  compromised: anything running in the gateway can read the seed, so rotation is the response, and it also stops
  the old DID from vouching for anything. Steps:
  1. Add a new path constant beside `APPROVAL_REQUESTER_PATH` in `src/dstack-key.ts` (for example
     `tinychat-bots/approval-requester-2`) with its own info string (`... approval-requester-2 v1`), switch
     `approvalRequesterSeedFromDstack` to it, and add the path to the TC-3773 allowlist. dstack derives a different
     key for the new path, so the DID is new.
  2. Deploy bots. The gateway prints the new DID once at start-up (`approval_requester`).
  3. Publish the new DID in this section and send it to OpenKey, so its table of known requesters lists "TinyCloud
     One" under the new DID. Until OpenKey has it, links from the new DID show as not verified.
  4. Once the old DID has no open request (a link lives about an hour, so one day is plenty), remove the old DID
     from OpenKey's table and the old path from the allowlist.

  Requests open at the switch keep their old DID in the body (`requesterDid`). The new gateway doesn't have that
  key, so it polls them with their grant key only; OpenKey accepts that once the owner has opened the link and
  refuses it until then, which ends such a request as failed and the owner asks anew. A deploy that rotates the key
  is best done when no request is waiting.
- **Stop now.** `DELETE /bots/<id>/secrets/<request id>` unlinks the sealed file and drops the gateway's in-memory
  copy (the grant and any cached TinyCloud session). Memory isn't zeroed. The volume has no backups. Until the
  DELETE lands, a request the supervisor lists as stopped, revoked, declined, expired or failed is refused anyway.
- **`call_with_secret { name, method, url, headers?, body? }`.**
  - `{{secret}}` may go only in the secret's own header (the catalog's header for a known service). It is refused in
    the address, the body, a header name or any other header.
  - The address must be https on port 443, an exact approved host, with no user info and no IP literal. Every
    address the name resolves to must be public; the connection is pinned to one of them on every call.
  - GET and HEAD always; a write method only where the secret's catalog entry lists it (`writes`, today POST for
    OpenAI, Anthropic, Google Gemini, ElevenLabs and Fireflies), never for an unknown secret. When writes are listed,
    the OpenKey reason and the secret card say so. The methods are saved with the request when it is made, and a
    call may use only those still in the catalog: a later widening never reaches an existing grant, a narrowing
    applies at once. A record saved without them is read-only.
  - Redirects aren't followed: Main is told where one pointed, with the value hidden.
  - The reply is read whole, up to 1 MiB (anything larger is refused) within 45 s; compressed replies are refused.
  - The value is hidden as written and in base64, base64url, URL-encoded, hex and JSON-escaped forms. This covers
    the body, the content type and the redirect target, and happens before the reply is cut to 100,000 characters.
  - Caps per secret per UTC day: 200 calls and 50 MiB of replies. Each bot makes one call at a time.
  - Approved access keeps working with questions off, until its date or Stop now.
- **`list_secrets`** gives `{ secrets: [{ name, state, sites, until? }] }` from the supervisor's list. `until` is
  `YYYY-MM-DD HH:MM UTC`. Approved access past its date shows as `ended`.
- **Logs** hold `{gateway:"secret", tool, outcome}` and result-check failures, never a name, an address, a header,
  a body or a value.

### Proposals from Main

Main can propose an action for the owner to approve with one tap; the service then does it, exactly once. The first
kind is `message_bots`: one message to 1 to 8 of the owner's other bots. It is the `propose_action` tool of the `app`
MCP server, listed and served under the same setting as `ask_owner` (on until the owner turns it off). `message_bot` reaches one bot per
owner message (the same bot again is fine); a message for more bots goes through a proposal. After a private read, even a message to one bot goes through an exact owner-approved proposal. The private-data mark stays set for unapproved exports.

- `propose_action { kind: "message_bots", targets, text }`: `targets` are 1 to 8 distinct keys of bots Main may
  message in this turn (never `main`), `text` is 1 to 2000 characters, kept as plain text with its lines (control,
  direction and format characters removed). A turn relayed from another bot may message no bot, so it cannot propose.
  It answers `{ id, state: "pending" }` at once. Refusals are fixed sentences (`ACTION_ERRORS` in `actions.ts`).
- Limits, owner-wide: 3 open proposals and 10 a day (UTC). A proposal the owner declined or that expired is final:
  the same kind, recipients and text (whitespace-normalized) is refused while its metadata is kept.
- The gateway issues each proposal a binding, `sha256(["tinycloud-action/1", owner, bot, kind, targets, text])`, and
  keeps it in `actions.json` beside the budget file. The owner's Send names that binding; the supervisor checks it
  against the stored proposal and recomputes it from the stored fields, marks the proposal `sending` (so a second Send
  is 409), then has the gateway spend it (`POST /bots/<id>/actions/spend { id, binding }`: 204 once, 409 for any other
  binding, bot, a second spend or after expiry plus an hour). Only after a spend does it deliver, by the path
  `message_bot` takes, to the recipients the backend admits for Main at that moment. A chat message is never an
  approval: the only way is the signed answer route.
- The supervisor collects proposals like questions (`POST /bots/<id>/actions/drain`, `PUT /bots/<id>/actions` with the
  counts, the final hashes and, at a turn's start, the recipients Main may name) into
  `/data/bots/<bot id>/actions.json`. Turning the setting off closes pending proposals as `stopped`, with nothing sent
  to Main.
- Routes, Main only:
  - `GET /v1/bots/main/requests` lists proposals beside questions: `{ id, kind: "action", action: "message_bots", state,
    askedAt, expiresAt, outside, resolvedAt?, targets, text?, binding?, outcomes?, undelivered? }`. `state` is
    `pending`, `sending`, `done`, `declined`, `expired` or `stopped`; `text` and `binding` are there only while pending;
    `outcomes` (`[{ key, delivered }]`) once done. The backend adds each recipient's current name.
  - `POST /v1/bots/main/requests/<id>/answer`: `{ "decision": "approve", "binding": "<64 hex>", "messageableBotKeys":
    [...] }` (the backend fills the keys) or `{ "decision": "decline" }`.
  - `appReply` tells Main the outcome with a fixed sentence around the recipients' keys (`ACTION_REPLIES`), under its
    own first line (`ORIGIN_LINES.action`); its history line has `decision: "action_approved" | "action_declined"`.
    Each recipient gets Main's message under the line for a message from another bot (`ORIGIN_LINES.bot`).
- Retention: the text goes when the proposal is decided or expires; metadata stays 7 days, at most 200.

### Saved state

The supervisor saves each bot's tmpfs to `/data/bots/<bot id>/state`: when a turn settles, with the sandbox paused
(`runsc pause` … `runsc resume`) for the copy, and on every stop, once the sandbox is confirmed gone and before the
tmpfs is unmounted. A start restores that copy into the fresh tmpfs before the sandbox starts. Every copy runs in its
own process, is killed past `BOTS_STATE_COPY_TIMEOUT_MS` (cause `timeout`; a paused sandbox is resumed), and:

- looks up every name through an open directory and follows no symlink, at any level;
- copies only directories, regular files and symlinks, each created fresh by the supervisor: directories 0700, files
  with their permission bits only (no setuid, setgid or sticky bit) and their times, symlinks with their target as
  text; no owner and no xattrs;
- checks that each directory and file it creates sits at its own path under the destination;
- stops at a device, FIFO or socket (`special_file`), past `BOTS_STATE_MB` of file data (`too_large`), past the
  tmpfs's file count (`too_many_files`) or past 64 directory levels (`too_deep`).

A save writes `state.new` and fsyncs it, renames `state` to `state.old` and `state.new` to `state`, fsyncing the
bot's directory after each rename, then removes `state.old` and fsyncs again; a start first finishes or undoes a swap
a crash interrupted, the same way. Each bot takes at most about 2 × `BOTS_STATE_MB` on the volume. A save that fails
or stops keeps the previous copy and logs `snapshot_failed` with its cause (`snapshot_skipped` if the sandbox could
not be paused). A restore that fails or stops fails the start with `state restore failed: <cause>` and leaves the
saved copy as it is.

Teardown gives `runsc run` a few seconds to finish on its own, then ends the sandbox. A stop is confirmed when a
sandbox runsc listed as running was killed, `runsc delete` succeeded, `runsc list` no longer shows it and its cgroup
holds no process. Only then is the state saved and the tmpfs unmounted. Otherwise the supervisor logs
`teardown_unconfirmed` and `snapshot_skipped` (cause `teardown_unconfirmed`), copies nothing and leaves the tmpfs
mounted; the bot's next start tries to confirm the end again and gets `bot_unavailable` until it is confirmed.

The supervisor reads the mount flags back from `/proc/self/mountinfo`: a state tmpfs without nosuid,nodev,noexec
fails the start, and a `bot-data` volume without nosuid,nodev (it is remounted that way at startup) stops the
supervisor from starting.

### Budget file recovery

If `budget.json` is unreadable or malformed, the gateway logs one line and exits with status 78:

```json
{"gateway":"refusing_to_start","reason":"budget file /var/lib/bots-gateway/budget.json is unreadable (…)","fix":"…"}
```

Under `restart: unless-stopped` Docker keeps restarting it, and every attempt logs the same line, so the loop is
visible in the container logs; bots get no model access meanwhile (their requests to the socket fail). To recover,
fix the file on the `bot-budget` volume as the gateway's user (65532), then restart the gateway:

- restore a known copy, or
- write a conservative file that blocks the rest of today:
  `{"day":"<today, YYYY-MM-DD UTC>","total":<BOTS_GLOBAL_DAILY_TOKENS>,"perBot":{}}`, or
- delete it, which starts today's counters from zero. Only do this if a reset is acceptable; the provider-side
  budget on the dedicated key is then the only limit for the rest of the day.

## Restoring a private bot's chat history

An additional private bot created with chat history enabled uses a signed POST to
`/v1/bots/<key>/messages/with-history`. The backend decides this from the owner’s roster.
The supervisor checks its grant before starting the turn and again before writing the first message.
If the service restarts between first authorization and first use, a 428 response tells the backend
it can verify the existing grant at the node, send it again and retry the turn once. A missing or
revoked grant stops the turn. Bot-to-bot deliveries require the recipient's active permission too.
Retries never turn on an archive or replay an interrupted response.

Deploy the supervisor and gateway together before the API, then the app. Older supervisors reject
the new path and older relays refuse the new admission result. Keep the updated API while enrolled
bots exist. Earlier APIs do not enforce this enrollment. The owner's stored chat history can be read
from another session. It does not rebuild a lost workspace, restore tools, or replay the conversation
to the model. Existing bots without an archive keep their current storage behavior.

## Configuration

Supervisor (`bots-supervisor`):

| Var | Default | |
| --- | --- | --- |
| `BOTS_SERVICE_SECRET` | required | unique 256-bit secret (at least 43 characters); `openssl rand -hex 32` |
| `BOTS_ADMISSION_CONTROL_KEY` | unset | admission control socket key from the deploy workflow |
| `BOTS_ACCEPT_LEGACY_OWNER_HEADER` | `0` | see [Deploy order](#deploy-order) |
| `BOTS_TEST_ACCOUNTS` | empty (nobody) | comma-separated addresses, or `*` |
| `BOTS_MODEL` | `z-ai/glm-5.2` | the backend's `REDPILL_DEFAULT_MODEL` default; required when `BOTS_INFERENCE_PROVIDER` is set to another provider |
| `BOTS_IDLE_MS` | `600000` | idle time after `session_settled` before a sandbox stops |
| `BOTS_SANDBOX_MEMORY_MB` / `_CPUS` / `_PIDS` | `1536` / `1` / `256` | per-sandbox cgroup limits |
| `BOTS_SANDBOX_OVERLAY_MB` / `_TMP_MB` | `512` / `256` | root layer and `/tmp` caps (inside the memory limit) |
| `BOTS_STATE_MB` | `256` | state tmpfs size (inside the memory limit, 64 files and directories per MiB) and the cap on its saved copy |
| `BOTS_TOTAL_MEMORY_MB` / `BOTS_TOTAL_PIDS` | `6144` / `2048` | all sandboxes and their restored state together |
| `BOTS_MAX_RUNNING` | `BOTS_TOTAL_MEMORY_MB / (BOTS_SANDBOX_MEMORY_MB + BOTS_STATE_MB)` (3) | sandboxes running at once; at most that quotient |
| `BOTS_MAX_PER_OWNER` | `10` | one owner's bots, `main` included, that this service holds; a new one past it is refused when announced |
| `BOTS_STATE_COPY_TIMEOUT_MS` | `60000` | a state restore or save still running by then is killed and fails |
| `BOTS_TURN_TIMEOUT_MS` | `300000` | a turn with no result by then is ended and its sandbox killed |
| `BOTS_MAX_TURN_BYTES` | `262144` | assistant text per turn |
| `BOTS_RETENTION_DAYS` | `30` | a bot's working state is deleted after this many days without use |
| `PORT` | `8080` | |

Gateway (`bots-gateway`):

| Var | Default | |
| --- | --- | --- |
| `REDPILL_API_KEY` | required for `tinycloud-hosted` | a dedicated RedPill key with its own provider-side budget, not shared with main chat |
| `BOTS_INFERENCE_PROVIDER` | `tinycloud-hosted` | model provider (`src/providers/`): `tinycloud-hosted`, `anthropic`, `google-gemini`, `openai`, `openrouter`, `local-ollama`, `local-openai-compat`. The compose file never passes it, so a CVM always uses the default |
| `BOTS_INFERENCE_API_KEY` | required for `anthropic`, `google-gemini`, `openai`, `openrouter` | the owner's own key, held in gateway memory only |
| `BOTS_INFERENCE_BASE_URL` | `http://127.0.0.1:11434` (Ollama) / `http://127.0.0.1:8080` | local providers only; must be `127.0.0.0/8` or `[::1]` |
| `BOTS_BACKEND_CALL_SECRET` | unset in local model-only runs | key for bot admission calls |
| `BACKEND_ORIGIN` | `https://api.tinycloud.chat` | HTTPS origin for bot admission at `/api/internal/bots/admit` |
| `BOTS_MODELS` | `BOTS_MODEL` | comma-separated model allowlist |
| `BOTS_MAX_TOKENS` | `8192` | |
| `BOTS_BOT_DAILY_TOKENS` / `BOTS_GLOBAL_DAILY_TOKENS` | `2000000` / `20000000` | UTC day |
| `BOTS_OWNER_DAILY_TOKENS` | `BOTS_BOT_DAILY_TOKENS` | all of one owner's bots together, UTC day |
| `BOTS_TURN_SOFT_LIMIT` | `0` (off) | when positive, log `turn_soft_limit` once as a turn first exceeds this settled token count; never pauses or changes the reply |
| `BOTS_MAX_BODY_BYTES` / `BOTS_MAX_RESPONSE_BYTES` | 4 MiB / 8 MiB | |
| `BOTS_UPSTREAM_CONNECT_TIMEOUT_MS` / `BOTS_UPSTREAM_TOTAL_TIMEOUT_MS` | `30000` / `600000` | |
| `BOTS_BODY_TIMEOUT_MS` | `30000` | request body deadline |
| `BOTS_BUDGET_FILE` | `/var/lib/bots-gateway/budget.json` | on the `bot-budget` volume |
| `TAVILY_API_KEY` | empty | Main's web access: the search provider's key; empty refuses every web call as unavailable |
| `BOTS_WEB_BOT_DAILY_SEARCHES` / `BOTS_WEB_BOT_DAILY_PAGES` | `100` / `300` | per bot, UTC day |
| `BOTS_WEB_GLOBAL_DAILY_SEARCHES` / `BOTS_WEB_GLOBAL_DAILY_PAGES` | `2000` / `6000` | all bots, UTC day |
| `BOTS_WEB_TIMEOUT_MS` | `20000` | per provider call |
| `BOTS_OWNERS_FILE` | `owners.json` beside the budget file | which owner each bot belongs to |

`BOTS_TEST_UPSTREAM_URL` and `BOTS_TEST_WEB_URL` exist only for local mocks: each must be a loopback `http://` URL, and
the compose file never passes either.

## Pinning

- gVisor release 20261102.0, sha512-checked in the Dockerfile.
- OMP `@oh-my-pi/pi-coding-agent@18.18.6` and every dependency from `sandbox/bun.lock`, installed with
  `bun install --frozen-lockfile`.
- The Bun base image by digest. The bot rootfs has no curl.
- In `docker-compose.phala.yml`, both images by digest, written into the file at deploy time.

## Why the supervisor has these capabilities

`runsc` needs `SYS_ADMIN`, `SYS_CHROOT`, `SETUID`, `SETGID`, `SETFCAP`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `CHOWN`,
`KILL`, with seccomp and AppArmor unconfined, to create a sandbox; this is the smallest set that passed the local
smoke (without `SETFCAP` the gofer fails with `fork/exec /proc/self/exe: operation not permitted`;
`DAC_READ_SEARCH` and `MKNOD` are not needed). Each bot's state is a tmpfs the supervisor mounts itself, so the
container needs no devices. At startup the supervisor remounts its cgroup2 namespace read-write (Docker mounts it
read-only), moves itself into a leaf cgroup so each sandbox can have its own limits, and remounts the `bot-data`
volume nosuid,nodev. If the host lacks any of this (a private cgroup namespace, the cpu, memory and pids
controllers, or one of those mounts), the supervisor exits before serving, and the container log shows the error
naming what is missing, for example
`supervisor needs a private cgroup2 namespace (cgroup: private); /proc/self/cgroup is "…"`,
`cgroup controllers unavailable: memory`, or the `mount` command that failed with its exit code and output. Under
`restart: unless-stopped` each restart logs the same error.

## Develop

```bash
cd bots
bun install             # standalone package: its own bun.lock, not a root workspace
bun test src            # unit tests
bun run build           # tsc --noEmit
DOCKER="sudo docker" PORT=28808 bun run smoke   # MOCK-model smoke, see below
```

`test/smoke.sh` builds the image and runs the real supervisor and gateway with gVisor, but with
`test/mock-upstream.ts` as the model (it always answers "pong"); the image never contains the mock. It shows the
SSE events for two owners, the busy rule, history, the running cap, a gateway restart (budgets kept, the bot
registered again), the idle stop and restart, a containment checklist (two sandboxes, aggregate caps, egress and
state isolation, caps, no network, no model key in a sandbox or the supervisor, no devices), and the saved state:
kept across a stop and start, with setuid bits dropped, symlinks kept as symlinks and nothing written outside; a FIFO
the bot makes stays inside gVisor, and a FIFO on the tmpfs stops the save while the previous copy stays. It exits 1
if any check fails. Report its result as a mock run. It removes everything it creates. CI
(`.github/workflows/bots.yml`) runs the unit tests and the typecheck on every PR touching `bots/`; the smoke needs a
Docker host and runs by hand.

## Deploying

`.github/workflows/deploy-bots-phala.yml` deploys a commit on main to the dedicated bots CVM:

```bash
gh workflow run deploy-bots-phala.yml --ref main -f ref=<full main SHA>
```

It builds `bots/` (`linux/amd64`) as `ghcr.io/tinycloudlabs/tinychat-bots:<sha>` and the backend's ingress image
(`infra/phala-ingress`) as `ghcr.io/tinycloudlabs/tinychat-backend:ingress-bots-<sha>`, writes both pushed digests
over `BOTS_IMAGE_DIGEST` and `INGRESS_IMAGE_DIGEST` in a copy of `docker-compose.phala.yml`, and deploys that copy
with the complete encrypted env set below. It checks the CVM runs the backend's pinned dstack OS image before and
after, syncs `allowed_envs`, and probes `/healthz` for `ok` through the CVM's TLS-passthrough host. The job summary lists the
commit, both digests, the rendered compose's sha256 and the env names. The `bot-data` and `bot-budget` volumes survive
deploys and rollbacks. Choose a revision that can read the working state already on the volume.

### Rolling out streaming history checkpoints

1. Deploy a revision with both journal readers while `BOTS_HISTORY_DRAFT_CHECKPOINTS` is unset. Verify the deployment
   and health check. Keep this SHA as a rollback target. Existing grants and archive receipts still apply.
2. Set `BOTS_HISTORY_DRAFT_CHECKPOINTS=true` in the `production-bots` environment and deploy the same SHA.
   The supervisor now saves each unfinished reply in `history.draft.json` beside its journal, outside sandbox mounts.
   A local version-2 marker ties the checkpoint to one bot, generation and turn. Completion or restart folds the
   reply into the usual version-1 journal before removing the checkpoint. The archive format is unchanged.
3. To stop separate writes, set the variable to `false` and redeploy the compatible SHA. Leave the variable set.
   Recovery happens when a bot's journal is opened, so an idle bot may still have a version-2 marker after rollback.
   Never remove a draft file to clear a recovery error. Earlier builds cannot recover these replies.

The bots service is live when this check passes. Run it the same way outside the workflow:

```bash
node .github/scripts/bots-healthz.mjs <APP_ID>-443s.<gateway> bots.tinycloud.xyz
```

`<APP_ID>-443s.<gateway>` is the CVM's TLS-passthrough host (the backend's `BOTS_SERVICE_CONNECT_HOST`), and the
certificate is checked against `bots.tinycloud.xyz`. The public name bots.tinycloud.xyz does not route; never probe it.

After the first deploy that carries secret requests, and after any OS image change, check that the gateway's user
(uid 65532) reached the key service:

```bash
phala logs dstack-bots-gateway-1 --cvm-id <BOTS_PHALA_CVM_ID> --stderr --since 15m -n 5000 | grep -E '"gateway":"secrets_(ready|unavailable)"'
```

Expect `{"gateway":"secrets_ready"}`. A `secrets_unavailable` line (for example `EACCES`) means secret requests stay
off: the routes answer 503, Main is offered no secret tools, and everything else runs as before. No group or root is
needed: on the pinned `dstack-0.6.6`, systemd creates `/run/dstack.sock` with `SocketMode=0777`
(dstack v0.6.6, `os/common/rootfs/dstack-guest-agent.socket`). The guest agent records the caller's uid only in its
access log, and `GetKey` is served by the v0 API at `/GetKey` on that socket with a hex `key`, derived the same way as
on 0.5, so the sealing key and the approval requester stay the same across the move. `secret-dstack.test.ts` fails when
the pinned OS image changes, so this gets checked again.

Its configuration lives in the `production-bots` GitHub environment:

| Name | Kind | |
| --- | --- | --- |
| `BOTS_PHALA_CVM_ID` | variable | the bots CVM; required, never the backend's `PHALA_CVM_ID` |
| `BOTS_INGRESS_DOMAIN` | variable | the bots TLS hostname; required |
| `BOTS_TEST_ACCOUNTS` | variable | the same list as the backend's; empty admits nobody |
| `BOTS_COURIER_ENABLED` | variable | `true` turns on Courier for the supervisor and the gateway, the same value as the backend's; defaults to false |
| `BOTS_HISTORY_DRAFT_CHECKPOINTS` | variable | optional, defaults to false. Applies to new drafts only when history is enabled |
| limit overrides from [Configuration](#configuration) | variables | optional, e.g. `BOTS_MODEL`, `BOTS_TOTAL_MEMORY_MB`, `BOTS_GLOBAL_DAILY_TOKENS`; empty keeps the compose default |
| `PHALA_CLOUD_API_KEY` | secret | deploy tooling only; never a CVM env |
| `BOTS_SERVICE_SECRET` | secret | the supervisor's secret, the same value as the backend's |
| `BOTS_BACKEND_CALL_SECRET` | secret | bot admission key |
| `BOTS_ADMISSION_CONTROL_KEY` | derived | control socket key from the deploy workflow |
| `BACKEND_ORIGIN` | variable | set from `TINYCHAT_BACKEND_URL` in the deployment environment, default `https://api.tinycloud.chat` |
| `BOTS_REDPILL_API_KEY` | secret | the dedicated RedPill key, written to the CVM as `REDPILL_API_KEY` |
| `BOTS_TAVILY_API_KEY` | secret | optional; the search provider key for Main's web access, written to the CVM as the gateway's `TAVILY_API_KEY` |
| `CLOUDFLARE_API_TOKEN`, `CERTBOT_EMAIL` | secrets | the ingress certificate |

`PHALA_GATEWAY_CNAME` is read from the CVM. No other secrets belong in this CVM.

The operator points `BOTS_INGRESS_DOMAIN` at the CVM with a DNS CNAME to its Phala gateway (`.gateway.cname`, shown
in the job summary).

The backend picks up `BOTS_ENABLED`, `BOTS_TEST_ACCOUNTS`, `BOTS_SERVICE_URL=https://<BOTS_INGRESS_DOMAIN>` and
`BOTS_POST_TIMEOUT_MS` from `production-api` variables and `BOTS_SERVICE_SECRET` and `BOTS_BACKEND_CALL_SECRET` from
`production-api` secrets, through `.github/workflows/deploy-backend-phala.yml`. `BOTS_ENABLED` defaults to `false`.
Sibling admission needs `BOTS_BACKEND_CALL_SECRET` set to the same value in `production-bots` and `production-api`.

### Moving to another node

The same workflow puts a new bots server on another Phala node:

```bash
gh workflow run deploy-bots-phala.yml --ref main -f ref=<full main SHA> -f new_server_on=prod15
```

The new server is a replica of the running one: the same app id, so the key service gives the gateway the same
sealing key and the same TinyCloud One approval key. `.github/scripts/phala-bots-node-check.mjs` checks that first: the
node must take its keys from a key service that gives this app the same public key as the running server's, offer the
pinned production OS image, and have a free slot. The `new_server_on` choice lists only nodes that pass. The workflow
then deploys `ref` to the new server, checks its OS image and `/healthz` like any deploy, and leaves the running server
as it is. The new server starts with empty `bot-data` and `bot-budget` volumes; the bots registry stays in the
backend's space and archived history stays on each owner's node.

The job summary ends with the switch, filled in with that run's values:

1. Set `BOTS_PHALA_CVM_ID` in `production-bots` to the new server, so later deploys go there.
2. Set `BOTS_SERVICE_CONNECT_HOST` in `production-api` to the new server's TLS-passthrough host and redeploy the backend.
3. Point `BOTS_INGRESS_DOMAIN` (CNAME) at the new server's gateway.
4. Once the backend uses the new server, delete the old one with `phala cvms delete`.

To add a node, check it with the script and add it to the `new_server_on` options.

### Deploy order

Set `BOTS_ACCEPT_LEGACY_OWNER_HEADER=1`, deploy the bots service, then the backend, then set it to `0` and deploy the bots service again. After each step, check that the bots service answers 200. Once it does with `0`, remove the variable.
