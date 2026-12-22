# TinyChat Deployment

TinyChat mirrors Listen's production topology:

| Layer | Host | URL |
| --- | --- | --- |
| Frontend (Vite SPA) | Cloudflare Pages | `https://tinycloud.one` (also `tinycloud.chat`, `home.tinycloud.xyz`) |
| Backend (Express on Bun) | Phala Cloud (TEE / dstack) | `https://api.tinycloud.chat` |

The backend runs in a Phala CVM behind a `dstack-ingress` sidecar that
terminates TLS for `api.tinycloud.chat` (Let's Encrypt via Cloudflare DNS-01).
The frontend is a static bundle; client routing (`BrowserRouter`) is handled by
the Pages SPA fallback in `frontend/public/_redirects`.

---

## From PR to verified deployment

Record the owner, target services, feature audience and one user-visible acceptance test in the PR.
Keep one person responsible for the handoff through verification. Use these states in the task or PR.

| State | Evidence and next step |
| --- | --- |
| In review | Check the target branch and overlapping work. Run `gh pr checks NUMBER --required`. If a required job was canceled, inspect the latest run for the same head and rerun the canceled job before merging. |
| Merged | Record the main merge SHA. Retarget dependent PRs to main, review their new diff and recheck required jobs. Wait for Release to finish versioning before choosing a deploy SHA. |
| Released | Record the exact source SHA and tags. A beta or Pages preview still leaves production unchanged. Review all included changes and the rollback revision before dispatch. |
| Deployed | Link each workflow run. Private bots have a [separate rollout](../bots/README.md#deploying). For compatible changes deploy those first, then use the existing [production workflow](../README.md#releases) for backend followed by web. Confirm the selected ref and health probe in the bots run. |
| Verified | Check the services below. Confirm the intended audience can perform the acceptance test and an ineligible account still lacks access. Record the outcome and any remaining feature flag or device rollout. |

Use an authenticated GitHub CLI and Node from the repo. These commands are read-only.

```bash
node scripts/release/status.mjs --pr 1373 --pr 1374
node scripts/release/status.mjs --pr 1374 --expect "$DEPLOY_SHA"
```

With `--expect`, pass the full **source commit** selected for deployment. The check fails if a listed PR
has no main merge in that history, the production commit does not reproduce the source tree, the branch moves,
a web host misses the production commit, or the API reports a different source revision.
For an intentionally partial rollout add `--target web` or `--target backend`.
Without an expected revision the command reports current versions and availability only.
The bots workflow link is a lead for manual verification. Its workflow SHA can differ from its requested ref.
The status command cannot verify a private chat, a device update, a feature flag or whether a later commit reverted behavior.

If an operation fails, report which services already changed, the last verified revision per service,
the blocker and the next responsible person. Check the deployment summary before retrying or rolling back.
Keep private prompts, account lists and credentials out of the report.

## 1. Frontend → Cloudflare Pages (`tinycloud.chat`)

The build output is `frontend/dist`. `VITE_*` values are baked at **build
time**. The production web build reads `wrangler.toml` `[env.production.vars]`
(every production value is listed there; `[vars]` is for previews), and those
values win over `frontend/.env.production`. Pages dashboard variables are
ignored at build time, so do not rely on them for `VITE_*`. Phone and desktop
builds read `frontend/.env.production` only. Keep the values both files set in
sync.

### Option A — Pages Git integration (production = the `production` branch)

Production web deploys happen only through the **Deploy production** workflow
(`.github/workflows/deploy-production.yml`), which the `Release` workflow
dispatches for a stable `@tinychat/frontend` release, after the backend deploy.
It checks that the current `production` tip was made by the workflow (or seeded
from `main`), creates a commit whose tree is exactly the released commit's,
fast-forwards `production` to it, waits for the Pages production build (the
`Cloudflare Pages` check on that commit), checks that `tinycloud.one` serves
that deployment and that the other web hosts serve its commit, and checks the branch still points at its commit before and
after. Every other branch, `main` included, only gets preview builds. Only
the `release-push` deploy key may update `production` (see the rulesets below).
To roll back, dispatch the workflow with the older release tag (`--ref main -f
tag=@tinychat/frontend@<version> -f backend=false`), or use Pages' own rollback.

The verifier reads every page of check runs with `filter=all`, matching the
`Cloudflare Pages` check name, `cloudflare-workers-and-pages` app and exact
deployment SHA. The newest completed noncancelled attempt, ordered by integer
check-run ID (not completion time), decides: success must supply a deployment URL
and be production, so an older production success cannot hide a newer preview.
Older completed nonsuccesses are superseded and each is logged on stderr.
Cancelled attempts are ignored. A newest completed nonsuccess fails closed unless
a newer-created matching attempt is unfinished; then the verifier waits within
the 30-minute build timeout. With no completed noncancelled attempt it also waits.
Missing, invalid or duplicate matching noncancelled IDs fail closed.
The live HTML, other-host commit and production-branch tip checks still apply.
The web job allows 55 minutes in total, including separate five-minute windows
for the deployment URL, the primary domain and each of the two default aliases.

In the Cloudflare dashboard → **Workers & Pages → Create → Pages → Connect to Git**:

- Repository: `TinyCloudLabs/tinychat`, production branch **`production`**
  (Settings → Builds → Branch control; the branch must exist before you can
  select it). Keep preview deployments on for all non-production branches.
- Framework preset: **None**
- Build command: `bun run build:packages && bun run build:frontend`
- Build output directory: `frontend/dist`
- Root directory: `/`
- Environment variables (Production) — **required**, this is how Git builds get
  `VITE_*`: `VITE_OPENKEY_HOST=https://openkey.so`,
  `VITE_BACKEND_URL=https://api.tinycloud.chat`,
  `VITE_TINYCLOUD_HOST=https://tee.node.tinycloud.xyz`

### Option B — Direct upload from your machine

```bash
# Requires: wrangler auth (bunx wrangler login) and access to the CF account
# that owns tinycloud.chat.
bun run deploy:frontend
```

`deploy:frontend` builds `@tinychat/frontend` (and its workspace deps via turbo)
and runs `wrangler pages deploy` using `pages_build_output_dir` from
`wrangler.toml`. The Pages project name is `tinychat`.

> ⚠️ Confirm `CLOUDFLARE_ACCOUNT_ID` (default `9959301f03d2db1a5fcf5e004278d467`,
> the TinyCloud Labs account) is the account that owns `tinycloud.chat`. Override
> with `CLOUDFLARE_ACCOUNT_ID=<id> bun run deploy:frontend` if not.

### Custom domain

Pages project → **Custom domains → Set up a domain → `tinycloud.chat`**. Because
the zone is already on Cloudflare, Pages creates the apex `CNAME`/flattening
record automatically. Add `www` as a redirect to the apex if desired.

### Release trust roots (deploy key + rulesets)

Release tags (`exo-desktop@*`, `@tinychat/frontend@*`, `@tinychat/backend@*`)
and the `production` branch may be written only by **deploy keys**, enforced by
two rulesets. (The GitHub Actions app cannot be a ruleset bypass actor in this
organization.) One write deploy key, `release-push`, is the only one the repo
has; its private half is the `RELEASE_PUSH_SSH_KEY` secret of the
`release-push` environment, which only `main` can use and which has no required
reviewer. `release.yml` pushes the `[skip ci]` version commit and its tags
atomically with it (main itself stays unprotected), and `deploy-production.yml`
pushes `production` with it, both through `scripts/release/deploy-key-push.sh`.
`main` stays unprotected (team workflow).

Order: set up the key and environment first, merge the release workflows that
push with it, then create the rulesets (earlier rulesets would block
`release.yml`'s tag push). The `production` branch must already exist, since the
branch ruleset also blocks creating it.

```bash
repo=TinyCloudLabs/tinychat

# 1. Deploy key with write access (the only write deploy key: every deploy key bypasses the rulesets).
ssh-keygen -t ed25519 -N '' -C 'tinychat release-push (GitHub Actions)' -f release-push
gh api -X POST repos/$repo/keys -f title='release-push: release tags + production (GitHub Actions)' \
  -f key="$(cat release-push.pub)" -F read_only=false

# 2. Environment usable from main only, no reviewers, holding the private key.
gh api -X PUT repos/$repo/environments/release-push \
  -F 'deployment_branch_policy[protected_branches]=false' \
  -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api -X POST repos/$repo/environments/release-push/deployment-branch-policies -f name=main -f type=branch
gh secret set RELEASE_PUSH_SSH_KEY --env release-push --repo $repo < release-push
rm -f release-push release-push.pub   # a lost key is replaced by generating a new one

# 3. After the release workflows are on main: the two rulesets, deploy keys as the only bypass.
gh api -X POST repos/$repo/rulesets --input - <<'EOF'
{
  "name": "production branch: release deploy key only",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/heads/production"], "exclude": [] } },
  "rules": [
    { "type": "creation" },
    { "type": "update", "parameters": { "update_allows_fetch_and_merge": false } },
    { "type": "deletion" },
    { "type": "non_fast_forward" }
  ],
  "bypass_actors": [{ "actor_id": null, "actor_type": "DeployKey", "bypass_mode": "always" }]
}
EOF
gh api -X POST repos/$repo/rulesets --input - <<'EOF'
{
  "name": "release tags: release deploy key only",
  "target": "tag",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/tags/exo-desktop@*", "refs/tags/@tinychat/frontend@*", "refs/tags/@tinychat/backend@*"], "exclude": [] } },
  "rules": [
    { "type": "creation" },
    { "type": "update", "parameters": { "update_allows_fetch_and_merge": false } },
    { "type": "deletion" }
  ],
  "bypass_actors": [{ "actor_id": null, "actor_type": "DeployKey", "bypass_mode": "always" }]
}
EOF
```

Rotate by adding a new key, updating the secret, then deleting the old key
(`gh api -X DELETE repos/$repo/keys/<id>`). Check that no other write deploy key
exists: `gh api repos/$repo/keys --jq '.[] | select(.read_only == false) | .title'`.

Residual risk: `main` is unprotected, so a writer can change `release.yml` or
`deploy-production.yml` on main and use the deploy key through the
`release-push` environment. The deploy key, its main-only environment and the
rulesets stop direct pushes, hand-made release tags, branch or tag-controlled
workflows, accidents and out-of-band deploys; they do not stop a malicious
writer. Treat write access to this repo as production access.

### One web build: tinycloud.one (canonical), tinycloud.chat and home.tinycloud.xyz

There is one frontend build. The web, the desktop app and the mobile apps all
run it, sign in with the root `manifest.json`, and open on Feed (named Home)
with the tabs Home, Chat, Apps, Recording, Connectors. There is no build flag
or host check that changes the product.

- **Pages project:** the Git-integrated `tinychat` project above serves all
  three custom domains: `tinycloud.one` (canonical), `tinycloud.chat` and
  `home.tinycloud.xyz` (`CNAME` to `tinychat-4jq.pages.dev`). The `web` job in
  `deploy-production.yml` verifies the URL in `TINYCHAT_FRONTEND_URL` (default
  `https://tinycloud.one`) and then every host in `TINYCHAT_ALSO_HOSTS`
  (space-separated, default `tinycloud.chat home.tinycloud.xyz`): each must
  answer `/version.json` with the deployed commit, or answer a 301, 302, 307 or
  308 whose `Location` is on the `TINYCHAT_FRONTEND_URL` host; otherwise the
  release is reported changed and unverified. The check doesn't follow
  redirects, so it doesn't check a redirecting host for the commit, and its log
  line says which answer it saw. A domain left on another Pages project (an
  old build, HTML for `/version.json`) fails that check.
- **Moving visitors off the legacy hosts:** origins do not share IndexedDB or
  localStorage, so a redirect would strand work kept only in the browser.
  `frontend/src/lib/originMove.ts` runs only on `tinycloud.chat` and
  `home.tinycloud.xyz`. It never moves a Google same-tab OAuth return
  (`state=tab.…`/`hometab.…` with `google_oauth_code`/`google_oauth_error`; its
  PKCE verifier is in this origin's sessionStorage), a page opened as a popup,
  `/agents` and `/agents/…` (the published setup and tarball links), or a page
  loaded with `?legacy=1` (below). Otherwise, before the app renders, it
  counts, across every account, work that exists only in this browser: capture
  sessions, quarantined recoveries, notes not saved or with local work left,
  outbox entries, local transcripts not yet saved, `exo-held-results` rows,
  note Markdown edits the space has not confirmed (`exo-recording-notes`),
  Private transcription jobs holding or producing a transcript, unsaved
  Upload-sheet jobs, and notes whose **audio is only local** (no
  `verifiedInSpace` receipt), plus Home answers and post drafts. The full store
  inventory, including the stores that are not counted and why, is in the
  comments of `originMove.ts`. None, and `https://tinycloud.one/version.json`
  names this same build's commit: `location.replace` to `https://tinycloud.one`
  with the same path, query and `#hash`. Otherwise (or if any check fails) the
  app runs as usual with a notice (`shell/OriginMoveNotice.tsx`) when work is
  held, and re-checks every 30 s, on focus and when back online. It never
  moves while the tab is signing in, re-authorising Connectors, connecting
  Google, streaming or drafting a chat reply, or editing a note
  (`deferOriginMove`). A visitor who moves signs in once on tinycloud.one.
- **Edge redirect (the `tinycloud-domain-redirects` Cloudflare Worker, TinyCloudLabs/internal
  `infra/tinycloud-domain-redirects`, routes on `tinycloud.chat/*` and
  `home.tinycloud.xyz/*` in front of this Pages project; the Pages `_redirects`
  file matches paths only):** a page load gets a 302 to `https://tinycloud.one`
  with the same path and query (`no-store`). The Worker's `worker.js` is the
  source of truth for what it lets through to this app instead: a request with
  the `tc_hold=1` cookie; `?legacy=1`; the same-tab Google sign-in return
  (`state` starting `tab.`, `hometab.` or `onetab.` with `google_oauth_code` or
  `google_oauth_error`); a request the browser says is not a page load
  (`Sec-Fetch-Dest` other than `document`, `iframe`, `frame`, `embed`,
  `object`: scripts, styles, images, fonts, `fetch`/XHR, the service worker and
  its imports); any method but `GET` or `HEAD`; and these paths: `/sw.js`,
  `/workbox-<hash>.js`, `/assets/*`, `/manifest.webmanifest`, `/version.json`,
  `/icons/*`, `/fonts/*`, `/agents` and `/agents/*`. Browsers keep the `#hash`
  across a 302 whose `Location` has none.
- **`tc_hold` cookie:** the edge redirect runs before the app, so it could
  strand local-only work. While the app holds work on a legacy host it sets
  `tc_hold=1` (host-only, `Secure`, `SameSite=Lax`, 400 days) so the rule lets
  the app load; it clears the cookie when nothing is held. A failed work check
  counts as held.
- **Recovering data left on a legacy origin (`?legacy=1`):** open
  `https://tinycloud.chat/?legacy=1` or `https://home.tinycloud.xyz/?legacy=1`.
  The Worker lets it through, the app stays on that origin, and it sets `tc_hold`
  so plain visits keep loading the app there. From that page the visitor
  uploads or saves their recordings and answers as usual; once nothing local is
  left, the app clears the cookie and moves them to tinycloud.one on its own.
- **`version.json`:** every build writes `{"commit": …}` to `/version.json`
  (`frontend/vite.config.ts`), served `no-store` with
  `Access-Control-Allow-Origin: *` (`frontend/public/_headers`): it holds only a
  commit hash, and a header can name one origin at most. The legacy hosts read
  it on tinycloud.one before moving a visitor, so deploying a build never moves
  anyone until tinycloud.one serves that same commit.
- **Google OAuth:** a page on `https://home.tinycloud.xyz` tags its `state`
  `home.`/`hometab.`, and a page on `https://tinycloud.one` tags it
  `one.`/`onetab.`, so the backend returns to that origin
  (`HOME_WEB_ORIGIN`); anywhere else the state is untagged and returns to
  `FRONTEND_URL`, except that when `FRONTEND_URL` is `https://tinycloud.one` or
  `https://home.tinycloud.xyz` it returns to `https://tinycloud.chat`, where
  held visitors (`tc_hold`, `?legacy=1`) start their flows.
- **Backend:** the backend accepts all three web origins through the
  `FRONTEND_ORIGINS` allowlist (default
  `https://tinycloud.chat,https://home.tinycloud.xyz,https://tinycloud.one`,
  plus `FRONTEND_URL`) for CORS, the SIWE domain check and the OAuth returns,
  whichever of them `FRONTEND_URL` names. See **CORS** under "Notes" in
  section 2.
- **Cutover order:** (1) deploy OpenKey with tinycloud.one as a first-party
  origin; (2) move `home.tinycloud.xyz` from the `tinycloud-home` Pages project
  to `tinychat` (remove it from `tinycloud-home`, add it to `tinychat`, point
  the `CNAME` at `tinychat-4jq.pages.dev`; keep `tinycloud-home` 7 days as a
  rollback target and stop deploying it by hand); (3) deploy the backend that
  carries the untagged-return rule above, with `TINYCHAT_FRONTEND_URL` set to
  `https://tinycloud.one` just before that deploy and not earlier (the backend
  writes the variable as `FRONTEND_URL` at deploy: Stripe returns land on
  tinycloud.one, untagged OAuth returns stay on tinycloud.chat); (4) deploy
  this web build and confirm all three hosts serve
  it; (5) check a held visitor stays, a clear visitor moves, and `?legacy=1`
  works on both legacy hosts; (6) deploy the Worker's forwards (its README, "Turn the forwards on").
- **Links the backend generates** keep using `FRONTEND_URL`: the Stripe
  checkout and portal returns (`/?billing=…`) and the connector-off link (the
  bare origin). All three hosts serve the same build, so those paths work on
  any of them.

---

## 2. Backend → Phala Cloud (`api.tinycloud.chat`)

### One-time: provision the CVM

```bash
phala auth login                      # uses your Phala Cloud API key
phala cvms create \
  --name tinychat-backend \
  --compose docker-compose.phala.yml \
  --vcpu 1 --memory 2048 --disk-size 20
# note the returned CVM id and gateway.cname
phala cvms get <CVM_ID> --json | jq '{id, app_id, gateway}'
```

`phala.toml` (`name = "tinychat-backend"`, `gateway_domain = "api.tinycloud.chat"`,
`gateway_port = 3001`, `profile = "tinycloudxyz"`) records the intended config —
make sure the `profile` matches your local `phala` CLI auth profile.

### One-time: DNS for `api.tinycloud.chat`

The GitHub Actions deploy verifies these before probing the public API; make
sure they are in place before the first deploy.
In the `tinycloud.chat` Cloudflare zone:

- `CNAME  api.tinycloud.chat  →  <gateway.cname from `phala cvms get`>`  (DNS only / grey cloud)
- `TXT    _dstack-app-address.api.tinycloud.chat  →  "<app_id>:443"`

The ingress sidecar also sets a CAA record automatically (`SET_CAA=true`).

### Deploy

**Via GitHub Actions (production CD):** a stable `@tinychat/backend` release
(merging the Release stable PR) runs **Deploy production**, which calls
**Deploy Backend to Phala Cloud** on the stable version commit before the web
deploy. Pushes to `main` and beta versions do not deploy. Deploy production is
the only manual entry: dispatch it from main with a stable `@tinychat/backend@X.Y.Z` tag
with `-f web=false` to redeploy or roll back the backend; an unreleased commit
needs `-f allow_unreleased=true -f confirm_sha=<its full SHA>`. The Phala
workflow builds + pushes the backend and ingress images to GHCR, verifies DNS,
deploys to the CVM, syncs the CVM's `allowed_envs` (frozen at CVM creation),
waits for `running`, probes `/health` + `/api/server-info`, and then requires
`/api/server-info` to report `backendRevision` = the deployed commit and
`backendVersion` = `backend/package.json`. `phala deploy --wait` waits 300 s for
the CVM to report ready; when that wait ends first, the deploy step polls
`/api/server-info` every 10 s for up to 10 more minutes
(`API_READY_EXTRA_WAIT_SECONDS`, `.github/scripts/phala-api-ready-wait.mjs`) and
continues only once it reports that same revision and version. If it does not
by then, or `phala deploy` fails in any other way, the deploy fails. Its summary states the production
backend afterwards: `unchanged` (failed before `phala deploy`),
`changed-verified`, or `changed-unverified` (the CVM may run the new image but a
later check failed; web is not deployed).

The backend workflow requires the exact production OS name/hash pinned in
`PHALA_OS_IMAGE` / `PHALA_OS_IMAGE_HASH` (`dstack-0.5.15`) and `is_dev=false`.
Dev images fail closed by default. Missing/malformed metadata or a different
name/hash also fails closed.

**TC-2843 transition exception:** a separately authorized manual dispatch of
`deploy-production.yml` may explicitly set
`allow_current_dev_os_until_tc2843=true` (default **false**). Only
`dstack-dev-0.5.12`, hash
`e866e987221db357129ebc3f066b6706ef955889ea95e5510acbdf3d3055186b`, and
`dstack-dev-0.5.15`, hash
`432b8a1e82ec8a90b3d30bb201e5d20a8bc5c05b69f1d8ba13687232dda5aebd`
(each name with its own hash, never mixed), with `is_dev=true`, are permitted. Push, schedule and originating workflow-call
events cannot enable this exception: the guard refuses the override unless
`github.event_name` is `workflow_dispatch`. The reusable backend workflow
forwards the dispatch choice; it does not provide an independent non-manual escape.
Accepted dev checks print a warning and append a **TC-2843** warning with the
exact tuple to the run summary. The OS-move PR (or first deploy after the move)
must remove this input and exception in the same change.

Both backend and bots run `.github/scripts/phala-os-guard.sh` and its self-tests
from a separate sparse checkout at `github.workflow_sha`, not the application
target ref. Checks run before building and after `phala deploy`, so rolling back
application code cannot restore an older dev-permitting guard. Bots has no
transition input and always requires the production tuple.
CI never changes the OS. An OS move requires its own reviewed, separately
authorized operation; do not treat a failed guard as permission to move it.
`phala deploy --image/--no-dev-os` is ignored for an existing CVM.

Production deploys go only through this workflow; the repository has no local
`phala deploy` script.

---

## 3. Required GitHub configuration (backend workflow)

Repository **secrets**:

| Name | Notes |
| --- | --- |
| `PHALA_CLOUD_API_KEY` | Phala Cloud API key (deploy + CVM read). |
| `BACKEND_PRIVATE_KEY` | Backend wallet key — its TinyCloud identity/DID. `bun run generate-key`. |
| `REDPILL_API_KEY` | RedPill key for the `/api/chat` proxy. |
| `CLOUDFLARE_API_TOKEN` | Zone DNS edit for `tinycloud.chat` (ingress DNS-01 + CAA). |
| `CERTBOT_EMAIL` | Let's Encrypt contact for the ingress cert. |
| `WEBHOOK_HMAC_MASTER` | Connector-webhook HMAC master. `openssl rand -base64 32`. Required only when `CONNECTOR_WEBHOOKS_ENABLED=true`; a weak value refuses to boot. |
| `WEBHOOK_HMAC_MASTER_PREV` | Rotation grace key — the outgoing master, set only while a rotation drains. |
| `LOG_HASH_SALT` | Salt for the public log stream's keyed hashes. Its own `openssl rand -base64 32` value; never derived from `WEBHOOK_HMAC_MASTER`. |
| `REQUEST_LOG_HMAC_KEY` | Keys the `account_hash` in the backend's shipped request records (TC-2537, `docs/dev-logging.md`). Generate once with `openssl rand -hex 32` and pipe it straight into `gh secret set` (environment `production-api`); never reuse another secret. Unset or weak only omits `account_hash`. Rotating it breaks joins across the rotation. |
| `STRIPE_SECRET_KEY` | Stripe secret key for `/api/billing` (`sk_live_…`; `sk_test_…` while testing). Optional until go-live — unset resolves everyone to the free tier and checkout/portal return `503 billing_not_configured` (`docs/stripe-setup.md`). |
| `STRIPE_WEBHOOK_SECRET` | Signing secret (`whsec_…`) of the Stripe webhook endpoint pointing at `/api/billing/webhook`. |
| `LEDGER_SERVICE_SECRET` | Shared secret for the Universal Ledger credits sidecar. Optional — unset disables the ledger client. |
| `ELIZA_SERVICE_SECRET` | Shared secret for the Eliza agent service. **Required** — the workflow's config check fails fast without it (agent triad with `AGENT_DID` / `ELIZA_SERVICE_URL`; unmounted `/api/agent` kills web search, cf. 2026-07-07). |
| `CONNECTOR_CREDENTIAL_MASTER` | Calendar autojoin credential-custody master. Its own `openssl rand -base64 32` value; reusing `WEBHOOK_HMAC_MASTER` is a hard boot error. Must SURVIVE redeploys — stripping it orphans every stored credential. |

Repository **variables** (all optional — defaults shown):

| Name | Default |
| --- | --- |
| `PHALA_CVM_ID` | _(required — no default; the workflow fails fast if unset)_ |
| `PHALA_INGRESS_DOMAIN` | `api.tinycloud.chat` |
| `TINYCHAT_BACKEND_URL` | `https://api.tinycloud.chat` |
| `TINYCHAT_FRONTEND_URL` | `https://tinycloud.chat` (web URL the `web` job verifies, and the backend's `FRONTEND_URL`: Stripe and connector-off links. Do not set it to `https://home.tinycloud.xyz` before the backend with the `FRONTEND_ORIGINS` allowlist is deployed; see "One web build") |
| `TINYCHAT_BACKEND_IMAGE` / `TINYCHAT_INGRESS_IMAGE` | `ghcr.io/tinycloudlabs/tinychat-backend` |
| `REDPILL_BASE_URL` | `https://tee.redpill.ai/v1` |
| `REDPILL_DEFAULT_MODEL` | `z-ai/glm-5.2` (must stay an offered model — a non-offered value warns and falls back at runtime; `backend/src/routes/chat.ts` ST11) |
| `CONNECTOR_WEBHOOKS_ENABLED` | `false` (ships dark: route unmounted, maintenance timer off, section hidden) |
| `ACCOUNT_ERASE_ENABLED` | `false` (ships dark: `POST /api/account/erase` is unrouted and answers 404, the erase service and its timer never start, the 91 day renewal lease cap is not applied and the app keeps the earlier delete flow. The erase rows (tombstones and unfinished erases) are read at boot with the switch off too, read only, so a session or renewal of an erased address stays refused; rows that cannot be read are logged as `[erase] rows_unreadable_switch_off` and boot continues with an empty set, while with the switch on boot is refused. Only the exact value `true` turns it on. `GET /api/billing/config` reports it as `accountEraseEnabled`, which is how the app picks its flow.) |
| `CONNECTOR_WEBHOOK_PUBLIC_ORIGIN` | _(empty — the minted callback host falls back to the request's `Host` header, with the scheme forced to `https`)_. Set it to `https://api.tinycloud.chat` before enabling the flag: this is the origin of the URL users paste into their provider dashboard, and a wrong host mints a webhook that silently never delivers. Origin only — `https`, no path, no trailing slash — or the companion router refuses to build. |
| `CONNECTOR_DRAIN_INTERVAL_MS` | `300000` (paces the queue-maintenance TTL/dead-letter sweep — under Option C nothing drains in the background) |
| `CONNECTOR_A_FETCH_CEILING_PER_HOUR` | `20` (per address, rolling hour) |
| `CONNECTOR_A_SECRET_READ_CEILING_PER_HOUR` | `20` (per address, rolling hour) |
| `AGENT_DID` | _(required — no default; the workflow's config check fails fast if unset)_ — the backend agent's DID (agent triad; the deploy's `/api/agent/session` probe asserts the mount) |
| `ELIZA_SERVICE_URL` | _(required — no default; the workflow's config check fails fast if unset)_ — Eliza agent service URL (agent triad) |
| `ELIZA_TASKS_ENABLED` | `false` (repo variable; only literal `true` routes admitted agent turns through Eliza `/tasks`) |
| `ELIZA_TASKS_TEST_ACCOUNTS` | _(empty — repo variable; comma-separated account addresses, trimmed and lowercased)_. **When tasks are enabled, an empty list admits all authenticated accounts.** Set an explicit canary list before enabling. |
| `GRANOLA_PROXY_ENABLED` | `false` (the `production-api` variable enables the Granola API proxy when set to `true`). To disable it, unset the variable and redeploy. The web import is enabled by `VITE_GRANOLA_CONNECTOR_ENABLED = "true"` in `wrangler.toml` under `[env.production.vars]`; remove that line and rebuild to hide it. Preview builds are unchanged. |
| `VITE_CONNECTOR_NAMED_KEY_WRITES` | `"true"` in `wrangler.toml` under `[env.production.vars]` (web) and in `frontend/.env.production` (phone and desktop builds, which run `vite build`: `desktop/src-tauri/tauri.conf.json` `beforeBuildCommand`, `bun run build:frontend` in the phone workflow). A build variable, not a backend variable. Builds with it save each connector key under its own encryption key; the production node must list `encryption-named-keys-v1` in its features. Preview builds leave it unset. To turn it off, remove both lines and rebuild; keys saved under their own key stay as they are. |
| `RENEWAL_BACKEND_ORIGIN` / `RENEWAL_NODE_DID` / `RENEWAL_RENEWER_DID` | _(empty — `POST /api/auth/verify-renewal` answers 503)_. Set all three or none (a partial set refuses to boot). The backend's public origin (`https://api.tinycloud.chat`, bound into the holder proof) and the production node's DID and renewer DID exactly as `/.well-known/tinycloud/node-keys` advertises them: the same values as OpenKey's `OPENKEY_RENEWAL_NODE_DID` / `OPENKEY_RENEWAL_RENEWER_DID`. The route relays the session's status invocation to `TINYCLOUD_HOST` and issues a bearer for at most 24 hours, never past the lease or the node-verified renewed end. Each address may renew 5 times a minute, counted only after the request's holder proof passes; nothing is keyed on the IP. The shared `/api/auth` bucket also applies. |
| `BOTS_ENABLED` | `false` (only literal `true` turns on tiny bots: the Home Main bot chat at `/api/bots`). Off unless `BOTS_SERVICE_URL`, `BOTS_SERVICE_SECRET` and a non-empty `BOTS_TEST_ACCOUNTS` are also set. |
| `BOTS_TEST_ACCOUNTS` | _(empty — comma-separated account addresses, trimmed and lowercased; the single entry `*` admits every account; an empty list admits nobody)_ |
| `BOTS_SERVICE_URL` | _(empty)_ — internal URL of the bots service; never exposed to browsers. |
| `BOTS_SERVICE_SECRET` | _(empty — repo **secret**)_ — bearer the backend sends to the bots service; never returned to clients. |
| `BOTS_BACKEND_CALL_SECRET` | _(empty — `production-api` environment **secret**; `POST /api/internal/bots/admit` is not mounted)_ — the key the bots gateway signs sibling-admission calls with; the same value as the `production-bots` environment secret of the same name, 32 random bytes (base64url) of its own, different from `BOTS_SERVICE_SECRET`. |
| `BOTS_POST_TIMEOUT_MS` | `360000` by default — overall proxy bound, clamped to at least `BOTS_TURN_TIMEOUT_MS` plus 60 seconds. An interrupted reply emits `reply_interrupted`; a service execution deadline emits `turn_timeout`. Set the same turn budget on the backend and bot deployments. |
| `MEETING_CONTENT_RETRIEVAL_ENABLED` | `false` (optional; only literal `true` enables controller routing for admitted accounts) |
| `MEETING_CONTENT_TEST_ACCOUNTS` | _(empty — optional comma-separated account allowlist; entries are trimmed and lowercased)_. For turns served by MCP chat (`MCP_CHAT_ENABLED`), a `*` entry admits every MCP account; the eliza-service path never honors `*`, and an empty list admits nobody on either path. |
| `MEETING_CONTENT_MODELS` | _(empty — optional comma-separated evaluated-model allowlist; entries are trimmed and matched exactly)_. On the eliza-service path an empty list admits no model; for turns served by MCP chat an empty list admits every offered model. |
| `CREDENTIAL_ROW_COUNT_SOURCES` | _(empty — optional comma-separated source names; when set to a source name, logs a single `credential_row_count source=<name> count=<N>` line at startup; read-only)_ |
| `CREDENTIAL_COUNT_ADMIN_KEY` | _(empty — optional repo **secret**; off unless set to at least 32 characters; one-time read-only count of stored credential rows at `/api/internal/credential-row-count`, used before a removal. The same key, header (`x-admin-key`) and gating also serve the read-only hosted AssemblyAI probe `GET /api/internal/assemblyai-status` (counts and tokens only: provider state, blocked reason and status, failed jobs in a row, pending and delayed jobs, heartbeat age; 60 successful reads/h, 5 failures/h). It also serves `GET /api/internal/calendar-autojoin-counts` (TC-916, only with calendar auto-join on): five counts of auto-join connections (`connections`, `enabled`, `enabled_with_email_scope_granted`, `enabled_with_verified_email`, `enabled_needing_reconnect`), never an address or email; 10 successful reads/h, 5 failures/h. With hosted mode on, the backend also writes one JSON line per event to stdout: `assemblyai_provider_blocked` and `assemblyai_jobs_failed_in_a_row` (both `alert:true`), `assemblyai_provider_recovered`, and `assemblyai_worker_heartbeat` every 60 s. AssemblyAI has no balance endpoint, so nothing polls one)_ |
| `PAYWALL_ENABLED` | `false`. This and every Stripe/credit/ledger row below may live as a repo **secret** or **variable** — secrets win (`docs/stripe-setup.md`). |
| `STRIPE_PRICE_PLUS_MONTHLY` / `STRIPE_PRICE_PLUS_YEARLY` / `STRIPE_PRICE_PRO_MONTHLY` / `STRIPE_PRICE_PRO_YEARLY` | _(empty — Stripe price ids `price_…`; see `docs/stripe-setup.md`)_ |
| `CREDIT_BUDGET_FREE` / `CREDIT_BUDGET_PLUS_WEEKLY` / `CREDIT_BUDGET_PRO_WEEKLY` | _(empty — code defaults in `backend/src/billing/tiers.ts`)_ |
| `AGENT_CHAT_BUDGET_STOP_MODE` | `finish_answer` (values: `finish_answer`, `hard_stop`, `predict_next_round`, `off`; invalid values warn and use the default; see `docs/credits.md`) |
| `AGENT_CHAT_BUDGET_PREFLIGHT` | `log` (values: `log`, `enforce`, `off`; `enforce` returns 402 `credit_budget_exceeded` before a turn starts; see `docs/credits.md`) |
| `EXO_CAPABILITIES_ENABLED` | _(empty — off; only exactly `true` mounts `/api/exo/v1`; see `docs/exo-capabilities.md`)_ |
| `LEDGER_SERVICE_URL` | _(empty — the ledger client is disabled when unset)_ |
| `LEDGER_AUTHORITATIVE` | `false` when neither the repo secret nor the repo variable is set. The deploy passes the configured value through, so check the repo setting rather than assuming the default. Turning it on is a deliberate cutover, not part of a routine deploy. |
| `LEDGER_OUTAGE_POLICY` | `bounded_k` |
| `TRANSCRIPTION_API_URL` | _(empty — repo **variable**; the TinyCloud Private Transcription API base URL. With `TRANSCRIPTION_API_KEY` set, `/api/transcriber/meetings` mounts and Settings → Transcriber lights up; either empty ⇒ 404 and the card says it is not configured)_ |
| `TRANSCRIPTION_API_KEY` | _(empty — repo **secret**; the `tc_live_…` project key minted with the transcription service's `create-key` CLI. Never reaches the browser)_ |
| `TRANSCRIPTION_BOT_NAME` | `TinyCloud Private Notetaker` (repo variable; the bot's display name in the meeting) |
| `TRANSCRIPT_SERVER_DELIVERY_ENABLED` | `false` (repo variable; gates the narrow user-space transcript writer, the ptx webhook and POST `/api/delegations`). On in production (`production-api`); needs **TC-825** on the node (tinycloud-node 1.26.43 or later). |
| `TRANSCRIPT_SERVER_DELIVERY_ADDRESSES` | _(empty = all addresses when enabled; set a comma-separated test cohort first)_ |
| `TRANSCRIPTION_WEBHOOK_URL` | _(empty = sweep/list/calendar hooks only; absolute HTTPS callback for new meetings, loopback HTTP allowed locally)_ |
| `TRANSCRIPTION_WEBHOOK_SECRET` | _(empty = unsigned-wake mode; when set, a `whsec_` plus 48 lowercase hex chars requiring raw-body HMAC)_ |
| `TRANSCRIPT_DELIVERY_SWEEP_MS` | `600000` (minimum `60000`; first pass after 30 s, at most 200 upstream calls per pass) |
| `TRANSCRIPT_DELIVERY_MAX_WRITES_PER_MIN` | `6` (minimum 1; one shared governor for each activation, SQL INSERT, KV PUT, state write, grant removal and recovered intent write) |

### Private Transcription server delivery (TC-641) — dark rollout runbook

The feature **ships off**. With the flag false, authenticated malformed
`POST /api/delegations` returns `403 delivery_disabled` before body parsing,
`GET /api/delegations/status` reports `delivery: disabled`, and
`POST /api/transcriber/webhooks/ptx` returns 404. Manual meeting-create
intents still persist and recover through idempotency lookup.
Turning the flag off, or removing an address from
`TRANSCRIPT_SERVER_DELIVERY_ADDRESSES`, removes that address's stored grant
(compare-and-delete) on its next `GET /api/delegations/status` or, while the
flag is on, the next worker sweep; until removal succeeds, status keeps
reporting the grant and the consent copy keeps disclosing it.

For a **dev-only** rollout after explicit approval, use a dedicated generated
backend identity, an explicit test-address cohort, the ptx project key and a
public HTTPS `TRANSCRIPTION_WEBHOOK_URL` ending in
`/api/transcriber/webhooks/ptx`. A missing webhook secret is allowed
temporarily: receipt is a wake, not authority, and completion still requires
the indexed id, signed owner-bound grant and upstream owner check. When ptx
provisions its `whsec_`, set `TRANSCRIPTION_WEBHOOK_SECRET` and verify that
unsigned requests now return 401. Do not log the key or signed envelope.
Keep the browser fallback; it waits ten minutes after a recorded completion,
then repairs a missing row/body on the next pass.

In a fresh signed-in browser session, ensure the connector tables are created
**before** a `[tinycloud.sql/read, tinycloud.sql/write]` and
`[tinycloud.kv/get, tinycloud.kv/put]` grant is minted. The backend cannot run
DDL with that grant. If status becomes `delivery: schema_missing`, a later
browser visit re-ensures the tables without replacing a healthy grant; the
worker retains the id and retries. Close all tabs, complete a dev ptx meeting,
wait for `[transcript-delivery] op=deliver result=written`, then open Library
and check both row and body. The sweep backs up lost webhooks. Observe retry
codes, write-governor saturation and queue progress for the canary.

**Production enable is blocked on TC-825**, the node SQL/DuckDB exact-database
scoping fix. The verified delegation confines abilities but the current node
does not confine SQL to the named database. No consent-copy change is part of
TC-641; `V3_VERDICT.json` remains unchanged. Sign-out does not revoke an
already minted grant: it expires with its parent SIWE session (at most 30 days),
and the browser fallback remains available thereafter. See
`docs/connector-webhooks-delegation-gate.md` §4 for the distinct Fireflies
decision and this new feature's gate.

### Eliza task rollout

Deploy a compatible Eliza service first and verify its authenticated `/capabilities`
response, build revision, provider profile, offered models and cancellation support.
Deploy TinyChat initially with `ELIZA_TASKS_ENABLED=false`. Keep `AGENT_DID`,
`ELIZA_SERVICE_URL`, `ELIZA_SERVICE_SECRET`, backend RedPill credentials and the
legacy meeting settings intact. `MEETING_CONTENT_MODELS` does not gate Eliza tasks.
The Eliza model map must cover the models offered by TinyChat; unsupported models
are rejected without automatic model replacement or legacy replay.

Before enabling, verify task and cancellation requests reach the same Eliza process,
and verify the deployed proxy/stream timeouts support the intended task budget.
Set a nonempty `ELIZA_TASKS_TEST_ACCOUNTS` canary list, then set the enable flag to
literal `true` and deploy through the existing workflow. Both keys are always
written into the encrypted deployment env file, including their off/empty defaults,
forwarded by compose and included by `Sync CVM allowed_envs`. Verify the actual
existing CVM's allowed names and resolved container settings. Changing a repository
variable alone does not change a running process: these settings require a backend
deploy/restart. An empty list is not a canary: with tasks enabled it admits all authenticated accounts, so set the list before enabling.

The allowed-name sync retains existing allowed names, but it encrypts the values
from the complete deployment env file. Keeping an allowed name does not preserve
an omitted value; preserve existing identity, custody, billing and other deployment
settings when preparing that file. Keep production local-validation flags unset or
false. To roll back task routing, deploy `ELIZA_TASKS_ENABLED=false`, verify new
requests use the legacy path and keep compatible Eliza endpoints available until
in-flight tasks finish or cancel. Do not replay uncertain requests.

### Legacy meeting content rollout

Meeting content retrieval stays off for a missing, empty or nonliteral enable flag.
A literal `true` with no accounts admits nobody. An admitted account with no
models keeps controller routing but gets content-unavailable responses. Emptying
the model list later withdraws content; disabling the flag restores legacy routing.
All three settings are optional deployment inputs. The committed defaults are
`false`, empty and empty. Comma-separated formats are illustrated only with
commented synthetic examples; these identify no admitted account or qualified model:

```dotenv
# MEETING_CONTENT_TEST_ACCOUNTS=0xabc,0xdef
# MEETING_CONTENT_MODELS=phala/example-model-a,phala/example-model-b
```

The deploy writes all three keys even when lists are empty. The existing
`Sync CVM allowed_envs` step reads that same env file and uses
`.github/scripts/phala-sync-allowed-envs.mjs` to add missing names and verify the
result. Plain `phala deploy` does not update an existing CVM's registered allowlist.
Before separately authorized enablement, an operator must verify all three exact
names above on the actual existing target, the sync outcome and the intended
deployed defaults. Edited YAML or a successful build does not supply that evidence.
If names remain absent, keep enablement blocked and investigate the supported target
update path; never recreate the CVM automatically.

> Any env var added to the deploy must land in **four** places or the CVM silently
> drops it: the deploy step's `env:` block, the `printf` ENV_FILE block it writes
> (this is what `allowed_envs` is derived from — there is no static list), the
> `environment:` map in `docker-compose.phala.yml`, and `backend/.env.example` +
> these tables. `webhook-deploy-env.test.ts`, `ledger-deploy-env.test.ts`,
> `meeting-rollout.test.ts` and `eliza-task-deploy-env.test.ts` pin this wiring; missing the second one is what unmounted `/api/agent` in
> production on 2026-07-07.

> `PHALA_CVM_ID` is read as a repo **variable** (not a secret) so it can be
> referenced in the workflow's top-level `env:`. Set it to the stable
> `app_<app-id>` identifier rather than an instance UUID; current Phala APIs use
> that app identity across CVM updates. The workflow's config check fails with
> a clear error if it is missing.

---

## 4. Connector webhooks (background sync) — what deploys, and the gates before it

**Ships dark.** `CONNECTOR_WEBHOOKS_ENABLED` defaults to `false`: the whole route
group is unmounted (every path 404s), the queue-maintenance timer never starts,
and the Settings section stays hidden. The post-deploy probe in
`.github/workflows/deploy-backend-phala.yml` asserts exactly that distinction —
mounted ⇒ `401` on a junk-signature POST, unmounted ⇒ `404`. Rollout is
**operator-only**; do not flip the flag on a shared environment as part of a
routine deploy.

### What the backend actually does (ingest shape: **Option C**)

Operator decision 2026-08-04, recorded with its grounds in
`docs/connector-webhooks-delegation-gate.md`. This is the shipped path for every
address:

- Fireflies signs a delivery to `/api/connectors/webhooks/{source}/{token}`; the
  backend HMAC-verifies the raw body, resolves the tenant from the URL token, and
  **queues the meeting id and a timestamp**. That is the entire server-side job —
  no outbound fetch, no drain kick, nothing written to the user's space.
- The backend **never receives the user's Fireflies API key** — it is never sent to
  us, never stored by us and never read by us — and it holds
  **no connector delegation**: `backendDelegationPermissions()`
  stays at v1's `threads/`-only scope
  (`backend/src/__tests__/consent-scope.test.ts` fails the build on any connector
  SQL/KV/secrets entry).
- Ingest happens in the **browser**, on the user's next authenticated visit:
  `POST /api/connectors/webhooks/drain` surfaces the ids, the browser fetches and
  writes them into the user's own space, and then settles them with
  `POST /api/connectors/webhooks/ack`. Unacknowledged ids stay queued for retry
  or expire on the 14-day TTL.
- The only recurring backend work is the bounded TTL / dead-letter sweep paced by
  `CONNECTOR_DRAIN_INTERVAL_MS`. It returns **counts, never ids**.

Operationally this means: **a queue that is not draining is a client-side
symptom, not a backend one.** Nobody but the user's own browser can move an item
out of the queue.

**Flipping the flag is an operator action.** No build step enables it, and the
gates below come first.

### OPERATOR PRE-ROLLOUT GATES

Both are the operator's to close. Neither has been performed by the build, and
nothing below may be reported as done on its behalf.

1. **Provider-dashboard registration check (32-character secret).** The signing
   secret this backend mints is the **32-character** base64url prefix of the HKDF
   stream, with `-`/`_` and no padding — the V-b amendment that replaced the
   unregistrable **43-character** form against Fireflies' documented 16–32
   character field (`docs/connector-webhooks-gate5-checklist.md` §2,
   `backend/src/__tests__/webhook-secret-length.test.ts`). The delivery URL
   carries a routing token of the older shape. Before enabling the flag for any
   real account, paste one minted URL + secret pair into the actual Fireflies
   Webhooks V2 dashboard and confirm the form accepts both lengths and character
   sets, saves, and delivers a signed test event that this backend answers `202`.
   **This check has not been performed** — it needs a real Fireflies account, so
   it could not be run from the build branch. If the dashboard rejects either
   value, the mint is what changes; do not work around it by weakening
   verification.
2. **Trust-proxy / client-IP canary.** The delivery rate limiter keys on the
   client IP behind Phala's `dstack-ingress`. Confirm the resolved IP is the
   provider's and not the ingress sidecar's before relying on the per-token
   limiter in production.

---

## Notes

- **Port:** the container listens on `3001` in production (`PORT=3001` is set in
  the compose/env), matching Listen and the ingress `TARGET_ENDPOINT`. Local dev
  still defaults to `3014`.
- **Ingress body cap:** the `infra/phala-ingress` image (dstack-ingress plus a
  cert-bootstrap wrapper) accepts an optional `CLIENT_MAX_BODY_SIZE` (positive
  integer of at most 6 digits with an optional `k`/`m` suffix, e.g. `2m`). When
  it is set, the wrapper writes `client_max_body_size` at nginx http level; when
  it is unset, nginx keeps its 1m default. An invalid value stops the container
  from starting.
  TinyChat's own compose leaves it unset. The eliza-service CVM, which uses this
  image, needs `2m` so it can accept tasks up to the 1,064,960-byte task contract.
- **No published port (TC-1012):** `docker-compose.phala.yml` does not publish
  `3001`; only `dstack-ingress` reaches it over the compose network. The deploy
  workflow refuses (before `phala deploy`) any ref whose compose publishes
  `tinychat-backend` ports, so rolling back to a pre-TC-1012 release needs the
  ports removal cherry-picked onto it first. After the new build is live it also
  requires `https://<app_id>-3001.<gateway>/health` to be closed (TLS accepted,
  no HTTP response) and fails on any HTTP status.
- **CORS:** the backend allows the web origins in `FRONTEND_ORIGINS`
  (comma-separated exact `http(s)` origins; unset means the built-in default
  `https://tinycloud.chat,https://home.tinycloud.xyz,https://tinycloud.one`, `DEFAULT_FRONTEND_ORIGINS`
  in `backend/src/cors-origins.ts`) plus `FRONTEND_URL`, which is always added;
  TinyCloud One's fixed Tauri and Capacitor origins; the TinyChat Cloudflare
  Pages project (`*.tinychat-4jq.pages.dev`); and the exact documented local
  origins on port `5186`. A malformed `FRONTEND_ORIGINS` entry stops startup.
  The Phala deploy does not pass `FRONTEND_ORIGINS`, so production uses the
  default and accepts all three web sites whichever one `FRONTEND_URL` names.
  Unrelated Pages projects, localhost ports, and lookalike domains remain
  blocked.
- **Home manifest (TC-2043):** deploy the backend that serves revision 3's
  manifest before the frontend revision gate. Existing web sessions re-sign
  once per device after the served bundle is available; native (mobile)
  sessions keep their previous grant until their next explicit sign-in. The `applications`
  KV grant is narrowed (next bullet); SQL covers Home's six databases. The Health Log
  and Recipes databases are no longer requested at sign-in: Home never opens
  them, and Share signs in on its own. Sessions made before that change still
  carry them. Notes has no runnable beta bundle.
  Adding a catalog database requires a manifest bump and another one-time
  sign-in. The `secrets` grants and backend delegation policy are unchanged.
- **Home manifest, narrowed KV:** the broad `applications` KV root
  entry is gone, with no revision bump. The manifest and the served bundle
  carry One's own folders and the voice-note job folder
  (`exo/voiceNotes/hostedJobs/`: get, put, del, list), and no other app's
  folder. Order: first the OpenKey Home native ceiling must list the
  voice-note job path, because the phone request carries every applications
  KV entry of the manifest and OpenKey refuses a path outside the ceiling
  (the `native-ceiling` check stays red until it does). Then the backend,
  which serves the manifest and keeps accepting the old root in its native
  sign-in check, so sessions signed on the earlier grant keep verifying. Then
  the web app and the phone app. No device is asked to sign in a second time:
  a session keeps the grant it was signed with until its next fresh sign-in
  (renewal does not change it), and a new sign-in asks for the narrow grant.
  The Ledger tile is listed only when Home can read the Ledger's listing key
  (`xyz.tinycloud.rocinante/board/release-relay.json`), so it is hidden for new
  sign-ins; the app opens by its URL and asks for its own read then. Drive's
  all-apps KV read is no longer in the sign-in grant either: on the web it
  asks when first needed (step-up), and Drive is not in the phone app.
- **SIWE audience (TC-1201):** `/api/auth/verify` checks the signed domain
  and URI before consuming the nonce. The web SDK signs the page host,
  including any port, and a canonical `did:key` session verification-method
  URI, not the page origin. Production signs `tinycloud.chat`; one-label
  branch/commit previews under `tinychat-4jq.pages.dev` sign their exact
  hostname; macOS desktop signs `localhost` (the dev desktop build signs
  `localhost` explicitly), and Windows desktop signs `tauri.localhost`. A
  local web build served on `localhost:5186` signs `localhost:5186`, which no
  backend accepts, so it cannot complete `/api/auth/verify`; test web sign-in
  on a one-label `tinychat-4jq.pages.dev` preview instead. Older clients signing the paired
  `https://<hostname>` URI remain accepted for those web domains. The
  production web domains are the hostnames of the `FRONTEND_ORIGINS` allowlist
  (tinycloud.chat, home.tinycloud.xyz and tinycloud.one, all signing the same way; see
  **CORS**); local and Pages hosts come from
  `backend/src/cors-origins.ts`. Native OpenKey sign-in (iOS and Android)
  signs its configured issuer domain (`openkey.so` by default) and a canonical
  `did:key` session URI, never a web HTTPS URI. Only this native domain
  requires a strict signed ReCap confined to Home's explicit
  `applications` scope and carrying at least one `xyz.tinycloud.tinychat/`
  app-path grant, which is the proof that the sign-in is for TinyChat. The root
  KV grant and the two named catalog databases (Health Log and Recipes) are
  tolerated next to it but never count as that proof on their own; other grants
  are rejected. The sign-in manifest no longer asks for the two databases, and
  the backend still accepts them from older sign-ins and renewals.
  Native sign-in requests every applications-space KV, SQL and hook entry of
  the served manifest except `tinycloud.space`; OpenKey's TinyCloud One native
  client ceiling matches it (TC-2720), and the `Native ceiling` CI job PARs that
  exact request against production OpenKey. Widen the ceiling before adding a
  manifest entry. The web sign-in does not use that client ceiling. Set
  `OPENKEY_SIWE_DOMAIN` on the backend if that client's `siweDomain` changes;
  never use the API host as the signed audience.
  Nonces remain single-use for five minutes, with at most 2048 pending per
  backend process; a full store evicts its oldest nonce rather than blocking
  new sign-ins. The shared `/api/auth` limit is 1200 requests per 15 minutes
  for all unauthenticated clients, not a per-IP limit.
- **Google OAuth return:** the client tags the `state` it sends, and the tag
  picks where `/callback` returns. An untagged state and `tab.<path>.<nonce>`
  return to `FRONTEND_URL` (the popup `postMessage` target, or a redirect to
  the path), except when `FRONTEND_URL` is `https://home.tinycloud.xyz`: then
  they return to `https://tinycloud.chat`, because the client tags every flow
  it starts on home.tinycloud.xyz or tinycloud.one. `home.<nonce>` and `hometab.<path>.<nonce>`
  do the same for the TinyCloud One site, but to the fixed `HOME_WEB_ORIGIN`;
  `one.<nonce>` and `onetab.<path>.<nonce>` do it for the fixed `TINYCLOUD_ONE_WEB_ORIGIN`;
  the nonce is base64url of at least 16 characters, and the path rules are the
  `tab.` ones. A return origin missing from `FRONTEND_ORIGINS` is refused at
  `/start` and gets the no-code page at `/callback`. `native.<nonce>` still
  returns to the app deep link, and `/desktop/start` accepts untagged states
  only. An unknown or malformed tag is refused at `/start` and `/callback`.
- **TLS:** Phala's `dstack-ingress` terminates TLS for the API. The backend's
  local-only `HTTPS_CERT_FILE`/`HTTPS_KEY_FILE` path is unused in production.
- **What's not included yet:** CI (`ci.yml`) and PR-preview deployments. Port
  Listen's `ci.yml` / `preview-phala-cloudflare.yml` / `preview-cleanup.yml`
  when you want them.
