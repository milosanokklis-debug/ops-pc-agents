# ops-qol-agents

ops-qol-agents are non-coding agents that help the owner with everyday tasks and responsibilities (Canvas homework, Gmail and calendar, scholarships, the concierge). They are separate from the coding agents in ops-controller.

They run on the owner's PC and talk to the ops-hub:

- **canvas/** reads Canvas in a dedicated Chrome profile and makes one homework Task per assignment. A failed or empty run becomes one important feed-health Task, closed by the next good run.
- **email/** reads each signed-in Gmail mailbox and makes an email Task for each thread worth acting on. An invite also becomes a calendar proposal the owner approves on the website.
- **scholarships/** is a weekly scout: one `claude -p` call with web search finds scholarships that fit `scholarships/criteria.md` and makes application Tasks.
- **concierge/** answers the owner's messages (website, phone) through `claude -p` and runs allowlisted hub actions. It is served on loopback for the Cloudflare tunnel and requires an Access JWT.
- **speech/** is one `speak(text)` with two engines: self-hosted Kokoro and ElevenLabs.
- **timers/** writes systemd user timers so the feeds run unattended.

They share **common/**, which holds the outbox, device key, hub delivery, secrets and model runner.

Requires Node 22.18 or newer, which runs the TypeScript sources directly. `./install.sh` runs `npm ci` when needed; then use `bin/ops-pc`.

## Set up a user

The unit is an OS user, not a PC, the same as ops-controller (its docs/owner-steps.md). Each user on a PC has their
own config (`~/.config/ops-qol-agents`), keychain entries (device key, Google client, Gmail tokens, ElevenLabs key,
Access token), state (`~/.local/share/ops-qol-agents`), systemd --user units, lane and hub device
(`ops-qol-agents:<user>@<host>`). A new PC is just its first user. Two users never share any of it.

`./install.sh` (the same as `bin/ops-pc setup`) sets up the user who runs it. Each step checks first and is skipped when
it is already done, so you can run it again at any time; a second run changes nothing. It writes only under your
home; the one system-wide change is `loginctl enable-linger <you>`. It never asks for or handles a password or a
token: every sign-in and dashboard step is printed as a `next:` line, then you run setup again.

```bash
./install.sh --lane personal --dry-run   # the plan, changes nothing
./install.sh --lane personal             # do it; read the next: lines at the end
```

What it does, in order:
1. checks the PC's tools: Node 22.18+, systemctl, loginctl, secret-tool (else keys go to 0600 files), and docker and
   cloudflared (machine-wide, for Kokoro and the tunnel; only checked).
2. `npm ci` in this checkout when `node_modules` is missing.
3. this user's config: lane, the concierge port and its public hostname. The first user gets `127.0.0.1:8788` and
   `concierge.example.com`; with `--user-only` the user gets the next free port from 8789 (printed) and
   `concierge-<user>.example.com`. A saved port and hostname are kept on later runs. Setup only sees ports that
   are bound now, so when two extra users set up before either concierge runs, give the second one `--port <n>`.
4. the device key (your keychain) and the registration you do on the website.
5. the feed timers, `systemctl --user`: Canvas 05:30, email 06:00 and 12:00, scout Mondays 07:00 (local time).
6. the concierge's unit and `concierge.env` (Access team and AUD); the service starts once both are set.
7. linger, so the timers and the concierge run while you are logged out.
8. the tunnel route: already there for the first user; for another user, a `next:` line with the dashboard route.

Flags: `--lane personal|work` (required), `--user-only`, `--port <n>` (pick the concierge port yourself),
`--dry-run`. A registered device keeps its lane: setup refuses another `--lane` (a new lane is a new device:
`ops-pc device init --force --lane <lane>`, register it, run setup with the new lane).

### This PC (my-pc), the first user

```bash
cd ~/code/new_ai_setup/projects/ops-qol-agents
./install.sh --lane personal --dry-run
./install.sh --lane personal
```

The device that is registered today keeps working: its key and id do not change, and it stays lane personal. Its
name on the website is only a label; rename it to `ops-qol-agents:<user>@my-pc` if you like.

### Another user on a PC (or the work PC)

Log in as that user, clone the kit and this repo under that user's home, and run the user-only setup:

```bash
gh auth login --hostname github.com --git-protocol https --web
gh repo clone milosanokklis-debug/new_ai_setup ~/code/new_ai_setup
gh repo clone milosanokklis-debug/ops-qol-agents ~/code/new_ai_setup/projects/ops-qol-agents
cd ~/code/new_ai_setup/projects/ops-qol-agents
./install.sh --user-only --lane work --dry-run
./install.sh --user-only --lane work
```

On a new work PC, the first user runs it without `--user-only`. Then the owner steps below, as that user.

## Renamed from ops-pc-agents

This repo was called ops-pc-agents. An existing install moves over on its own, and nothing is deleted:
- Data dirs: the first `ops-pc` command moves `~/.config/ops-pc-agents` and `~/.local/share/ops-pc-agents` (config,
  file-fallback secrets, `state.db`, the Chrome profile, the Canvas session) to the `ops-qol-agents` names and leaves
  a symlink at each old path. When both the old and the new dir exist it moves nothing and warns, naming both. With
  `OPS_PC_HOME` set nothing moves.
- Keychain: a secret found only under the old service `ops-pc-agents` is copied to `ops-qol-agents` on first read.
  The old entry stays.
- The checkout: ops-controller's updater and `setup.sh` move `~/code/ops-pc-agents` to `~/code/ops-qol-agents`, leave
  a symlink and point `origin` at the new GitHub URL (the old URL redirects).

The symlinks keep anything that still uses an old path working; you can remove them once nothing does.

These keep the short `ops-pc` name on purpose, because they are live state outside this repo: the `ops-pc` CLI,
the `OPS_PC_*` environment variables, the `ops-pc-*` systemd units (`ops-pc-concierge.service`,
`ops-pc-<feed>.timer`) and the Cloudflare Access app and service-token names (`ops-pc concierge`, `ops-pc tts`,
`ops-pc-concierge`). Renaming them would orphan running units, saved settings and Access policies. Devices registered
before the rename keep their `ops-pc-agents:` names; new ones get `ops-qol-agents:`.

## Commands

| Command | What it touches |
|---|---|
| `./install.sh --lane <lane> [--user-only] [--port <n>] [--dry-run]` | `ops-pc setup`: sets up this OS user (see "Set up a user"). |
| `ops-pc device init [--force] [--lane personal\|work]` | Makes this user's device key (hub client). The key goes to the keychain (service `ops-qol-agents`, account `device-key`), or to a 0600 file. `--lane` saves the lane in config.json (default personal). Prints the public key, lane and device name (`ops-qol-agents:<user>@<host>`) to register. Never touches ops-controller's `ops-hub` key. |
| `ops-pc device set <id> [--url <hub>]` | Writes the device id and hub URL to `~/.config/ops-qol-agents/config.json` (0600). |
| `ops-pc device show` | Reads the config and key. Prints the id, hub, lane and public key. |
| `ops-pc canvas login` | Opens Chrome (headed) with the Canvas profile so the owner can sign in by hand. Saves the Canvas session cookies to `~/.local/share/ops-qol-agents/canvas-session.json` (0600). |
| `ops-pc canvas probe` | Opens the dashboard and one course read-only. Prints the shape of the JSON the pages loaded (paths, keys, counts; no values). Fails with a sign-in error if signed out. |
| `ops-pc canvas run --print` | Reads Canvas read-only and prints the Tasks with counts. Writes nothing and never calls the hub. |
| `ops-pc canvas run` | Reads Canvas and estimates new tasks (one `claude -p` call). Writes the outbox, then delivers. |
| `ops-pc canvas status` | Reads the outbox: last run, seen, delivered, pending, error. Never calls the hub. |
| `ops-pc email setup-client` | Reads the planner's Google client id and secret from stdin, without echo. Stores them in the keychain (account `google-client`) and never prints them. |
| `ops-pc email login <label>` | Google sign-in for one mailbox: prints the URL and listens on the loopback redirect. Stores the refresh token in the keychain (account `gmail:<label>`) and the label and address in `~/.config/ops-qol-agents/mailboxes.json` (0600). |
| `ops-pc email run --print` | Reads each mailbox (Gmail GET only) and classifies new threads (`claude -p`). Prints the kept threads with class and importance. Changes no cursor or known-thread state and never calls the hub. |
| `ops-pc email run` | As `--print`, then writes the outbox, moves each mailbox's cursor, marks replied tasks done and delivers. |
| `ops-pc email status` | Reads the outbox and prints one line per mailbox: last run, seen, delivered, pending, error. Never calls the hub. |
| `ops-pc scholarships run --print` | Runs the scout and prints the matches. Writes nothing and never calls the hub. Refuses while `scholarships/criteria.md` is still the template. |
| `ops-pc scholarships run` | Runs the scout (`claude -p` with WebSearch and WebFetch only), dedupes links, queues new application Tasks and delivers. |
| `ops-pc scholarships status` | Reads the outbox: last run, matches, pending. Never calls the hub. |
| `ops-pc timers install --print` | Prints the systemd user units. Writes nothing. |
| `ops-pc timers install` | Writes the units to `~/.config/systemd/user/` and enables the timers: Canvas 05:30, email 06:00 and 12:00, scout Mondays 07:00 (local time). |
| `ops-pc timers status` | `systemctl --user list-timers` for the ops-pc timers. |
| `ops-pc concierge ask [--conversation <id>] <text>` | One concierge turn without the server. Reads and writes the hub like the service does. |
| `ops-pc concierge ask --print ...` | Same, but only reads the hub: no hub writes, no held job, no history, no email start. |
| `ops-pc concierge serve` | Starts the service on this user's port (`127.0.0.1:8788` for the first user). Refuses to start without `OPS_PC_ACCESS_TEAM` and `OPS_PC_CONCIERGE_AUD`. |
| `ops-pc concierge status` | History mode, conversations, pending sends, whether the Access service token is set, where the Claude token comes from, Access settings, port. Never calls the hub. |
| `ops-pc concierge setup-token` | Reads an Access service token (client id and secret, two lines on stdin) into the keychain. Never prints it. |
| `ops-pc speech say --print <text>` | Prints the engine, URL and body it would send. Sends nothing. |
| `ops-pc speech say <text>` | Speaks with the chosen engine and saves the audio to `~/.local/share/ops-qol-agents/speech/`. |
| `ops-pc speech engine <kokoro\|elevenlabs>` | The one setting that picks the engine (`~/.config/ops-qol-agents/speech.json`). |
| `ops-pc speech setup-key` | Reads the ElevenLabs API key from stdin into the keychain. Never prints it. |
| `ops-pc speech status` | Engine, whether the key is set, and the last call. |

Local state lives outside the repo. The outbox, run history, cursors, known threads, estimate cache, Chrome profile and Canvas session are in `~/.local/share/ops-qol-agents/`. Settings are in `~/.config/ops-qol-agents/`. `OPS_PC_HOME` moves both, which the tests use.

## Delivery and the hub contract

`run` queues each Task in the SQLite outbox (`state.db`), then sends every pending row to `POST /d/v1/tasks/upsert`, signed with the device key. A row counts as delivered only when the hub answers 200.

If the hub refuses a body (4xx other than 401 or 403), that row stays pending with its error and delivery goes on. A network error, a 5xx, a 401 or a 403 stops delivery. The rows stay pending and go out on the next run. Resending is safe because the upsert is idempotent on `(source, source_id)`.

Upsert overwrites status, so the two feeds treat it differently:

- **Canvas** sends every assignment on every run: `done` if submitted, `open` otherwise.
- **Email** sends a thread once, on first sight. Its thread id is then known, so a task the owner closed is never reopened. A thread goes out again only to mark it `done`. That happens when the mailbox has sent a message in it after the task was created.

The Task fields follow the contract:

- **Canvas:** source `canvas`; source_id `<course_id>:<assignment_id>`; kind `homework`; due_at in UTC; estimate_min from the model, or null.
- **Email:** source `gmail`; source_id the thread id; kind `email`; url the Gmail thread link; meta `{sender, mailbox, class}`, plus `invite: true` for invites.

Every Task goes out in this user's lane (config.json, set by setup; `personal` when unset), because the hub ties a device to one lane.

Hub calls other than task upserts (calendar proposals, task progress) go through a second outbox, the send outbox, with the same delivery rules: a row is delivered only when the hub accepts it.

## Concierge

`POST /message {conversation_id, text, message_id?, attachments?}` returns `{reply, attach?}` (attachments and images: [docs/concierge-jobs.md](docs/concierge-jobs.md#attachments)). `POST /run/email` starts the email feed now (the website's button). Every request needs a valid `Cf-Access-Jwt-Assertion`: RS256, signed by the team's keys, with the app's aud, the team's issuer and a future exp. Anything else gets 401 before any work. A person's login and a service token both arrive as this JWT. The server binds 127.0.0.1 only, on this user's port; the PC's tunnel reaches it (see [docs/tunnel.md](docs/tunnel.md)).

Each turn is one `claude -p` call (Sonnet by default, never Haiku, no tools). The model picks actions from an allowlist; the code checks each action's arguments and runs it:

| Action | Hub call |
|---|---|
| query_tasks (today, next, due, open) | `GET /d/v1/quick/<which>` or `GET /d/v1/tasks?status=open` |
| query_calendar | `GET /d/v1/schedule?from&to` |
| capture_task | `POST /d/v1/tasks/upsert` (source manual), through the send outbox |
| mark_progress | `POST /d/v1/tasks/<id>/progress` for `#n` in the last list, through the send outbox |
| propose_calendar_change | `POST /d/v1/proposals`, through the send outbox |
| answer_question | `POST /v1/questions/<id>/answer` with the Access service token |
| create_job | `POST /v1/jobs` with `flow: "v3"` then `POST /v1/jobs/<id>/submit` (draft to qualifying, where the opsctl listener picks it up), with the Access service token, only after the owner replies exactly `yes` or `confirm` within 30 minutes; the reply shows the whole job prompt first |
| run_email_now | `systemctl --user start --no-block ops-pc-email.service` |

Task titles and other hub text are shown by the code, cleaned to one line, never taken from the model's text. Conversation history is kept locally (`concierge status` says so) until the hub serves its conversation routes.

## Scholarship scout

The scout's model has WebSearch and WebFetch and reads the criteria, so a hostile page could try to steer it into fetching a URL that carries them. Keep `criteria.md` free of personal data (no name, address, ID or grades beyond ranges). Its output is only links that become tasks: open them with the usual care.

## Speech

Kokoro: `POST <OPS_PC_KOKORO_URL>/v1/audio/speech {model: kokoro, input, voice: af_heart}`, the OpenAI-compatible route of Kokoro-FastAPI. ElevenLabs: `POST /v1/text-to-speech/<voice>` with the `xi-api-key` header from the keychain. Errors show only the HTTP status, never the key or the reply body.

## How Chrome is driven

Playwright drives the installed Chrome (`OPS_PC_BROWSER_CHANNEL`, default `chrome`) with a dedicated persistent profile (`OPS_PC_CANVAS_PROFILE`). Only the owner signs it in, by hand, through `canvas login`.

Chrome drops Canvas's session cookies when the window closes. So `login` saves them while the owner is signed in, and the reader adds them back before its first page.

The reader is read-only by construction:

- **No input helpers.** It exposes no click, fill or submit helper.
- **Network requests.** It aborts every non-GET request and refuses WebSockets. It removes service workers, Worker, SharedWorker, WebTransport and RTCPeerConnection from pages.
- **Data source.** It only listens to the JSON responses the pages load themselves. It never sends its own `/api/v1` requests.
- **GraphQL exception.** The Canvas dashboard loads its courses with `POST /api/graphql`. That exact same-origin path is allowed only when every operation in the body is a `query`. Mutations, subscriptions and anything unparsable are aborted. Only operation names are logged.

A sign-in page, or zero courses or assignments, ends the run with an error that says which, and nothing is delivered.

## How model work starts (never the Claude API)

`common/model.ts` runs Claude Code headless:

```
claude -p --model sonnet --output-format json --json-schema <schema> --no-session-persistence \
  --setting-sources user --strict-mcp-config --disable-slash-commands --tools "" --permission-mode dontAsk
```

The prompt goes on stdin, and the answer is the result's `structured_output`, checked by a validator.

The child's environment has every `ANTHROPIC_*` and `CLAUDE_CODE_USE_*` variable removed. The subscription token is looked up in this order and passed to the child only as `CLAUDE_CODE_OAUTH_TOKEN` (env, never argv): (1) the keychain (secret-tool service `claude-code`, account `oauth-token`; the lookup gives up after 5 s; `OPS_PC_KEYRING_TIMEOUT_MS` changes that), (2) the `CLAUDE_CODE_OAUTH_TOKEN` variable, (3) the file `${XDG_CONFIG_HOME:-~/.config}/ops/claude-token`, the raw token on one line, which ops-controller's setup.sh writes on a PC with no keyring. A token file readable by group or others is refused (`chmod 600` it). With none, the child uses the interactive Claude Code login. `ops-pc concierge status` prints a `claude token:` line saying which store it found, never the value. When a model call fails, the concierge answers 502 `model_failed` and logs `concierge: model failed: <reason>` to stderr (`journalctl --user -u ops-pc-concierge`).

The child has no tools and no MCP servers, because the mail and page text it reads is untrusted. Validator messages are never passed on, since they can quote model output.

How each feed uses the model:

- **Canvas:** one call per run estimates minutes for new assignments from submission types and points only (no titles). Estimates are cached per assignment. A failed call leaves estimate_min null.
- **Email:** one call per mailbox run, in batches of 50 threads. The call sees the subject, the latest sender and snippet (trimmed), whether the owner wrote in the thread, and the rule in [email/IMPORTANCE.md](email/IMPORTANCE.md). It returns a class (`reply_owed`, `deadline`, `invite`, `ignore`), important, and a stated due date. A failed call or any missing or invalid class fails that mailbox's run: its error shows in status, its cursor stays and nothing from it is queued. A class is never guessed.

## Email intake details

- **Sign-in.** It uses the planner's Google OAuth client. It is the same client, so there is no second one. The redirect is `http://localhost:8740/oauth2callback` (`OPS_PC_OAUTH_REDIRECT`), which the owner added to that client. The flow asks for `openid email gmail.readonly` offline with PKCE (S256) and a random state. A callback with the wrong state is refused, and the sign-in keeps waiting for the real one. A missing refresh token or a missing gmail.readonly grant stores nothing. A refused refresh token makes the mailbox report `sign in again: email login <label>`.
- **Since the last run.** Each mailbox has a cursor: the last good run's start, less 60 s. Gmail is searched with `after:<cursor>`. The first run looks back 7 days (`OPS_PC_EMAIL_LOOKBACK_DAYS`). If a run finds more than 500 threads (`OPS_PC_EMAIL_MAX_THREADS`), the mailbox fails and its cursor stays, so nothing is skipped.
- **Replies.** An open email task is checked for a reply for 30 days after it was created; after that it stays open and is not fetched again.
- **Read only.** The Gmail client has GET calls only: the thread list, and threads with `format=metadata` (From and Subject). It has no send, draft, label, archive or delete call.
- **No mail text in state.** Status, the run record and error text hold no subject, sender or snippet. `--print` shows subjects, with control characters stripped.

## Settings (environment)

| Variable | Default |
|---|---|
| `OPS_PC_HOME` | XDG dirs (`~/.local/share`, `~/.config`) |
| `OPS_PC_HUB_URL`, `OPS_PC_DEVICE_ID` | from `device set` (the hub URL defaults to `https://hub.example.com`: run `ops-pc device set <id> --url <your hub>`) |
| `OPS_PC_DOMAIN` | `example.com`: your Cloudflare zone, used by `setup` for the concierge hostname (first run only) |
| `OPS_PC_ACCESS_TEAM` for setup | prefilled into the new `concierge.env` (your Zero Trust team name) |
| `OPS_PC_SECRET_STORE` | `auto` (keychain, else 0600 files); `keychain` or `file` force one |
| `OPS_PC_CANVAS_URL` | `https://champlain.instructure.com` |
| `OPS_PC_CANVAS_PROFILE`, `OPS_PC_BROWSER_CHANNEL`, `OPS_PC_TZ` | state dir profile, `chrome`, system zone |
| `OPS_PC_CLAUDE_BIN`, `OPS_PC_MODEL`, `OPS_PC_MODEL_TIMEOUT_MS` | `claude`, `sonnet`, 300000 |
| `OPS_PC_OAUTH_REDIRECT`, `OPS_PC_OAUTH_TIMEOUT_SEC`, `OPS_PC_NO_BROWSER` | `http://localhost:8740/oauth2callback`, 300, unset (opens the browser with xdg-open) |
| `OPS_PC_EMAIL_LOOKBACK_DAYS`, `OPS_PC_EMAIL_MAX_THREADS` | 7, 500 |
| `OPS_PC_GOOGLE_AUTH_URL`, `OPS_PC_GOOGLE_TOKEN_URL`, `OPS_PC_GMAIL_URL` | Google's (https only; tests point them at loopback fakes) |
| `OPS_PC_SCHOLARSHIP_CRITERIA` | `scholarships/criteria.md` |
| `OPS_PC_ACCESS_TEAM`, `OPS_PC_CONCIERGE_AUD` | unset: `concierge serve` refuses to start |
| `OPS_PC_CONCIERGE_PORT`, `OPS_PC_CONCIERGE_MODEL` | config.json `concierge_port` (set by setup), else 8788; `sonnet` (any haiku model falls back to sonnet) |
| `OPS_PC_ACCESS_TEAM`, `OPS_PC_CONCIERGE_AUD` in the service | from `~/.config/ops-qol-agents/concierge.env` (setup makes it) |
| `OPS_PC_PERSON_URL` | the hub URL (where the concierge sends person-only calls with the service token) |
| `OPS_PC_GITHUB_OWNERS` | comma list of GitHub accounts a concierge job may name (default `milosanokklis-debug`). `create_job` accepts `name`, `owner/name` or a `github.com` URL and sends `owner/name` (a bare name gets the first listed account); any other owner is refused |
| `OPS_PC_KOKORO_URL`, `OPS_PC_ELEVENLABS_URL` | `http://127.0.0.1:8880`, `https://api.elevenlabs.io` |

## Owner steps (per user)

Run `./install.sh --lane <lane>` (add `--user-only` for a second user on a PC), then each `next:` line it prints,
then setup again until it prints no `next:`. The steps, as that user:

1. Device: register it on the website (Devices) with the name, lane and public key setup printed, then
   `ops-pc device set <device id>`. Until then deliveries stop with "no device id".
2. Concierge settings: put the AUD tag of the Access app `ops-pc concierge` in `~/.config/ops-qol-agents/concierge.env`
   (`OPS_PC_CONCIERGE_AUD=`), then run setup again; it starts the service ([docs/tunnel.md](docs/tunnel.md)).
3. Second user only, tunnel: in the Cloudflare dashboard, Networking → Tunnels → `my-pc-tunnel` (on the work PC:
   `work-pc-tunnel`) → Routes: add `concierge-<user>.example.com → http://localhost:<port>` (the port setup printed),
   and add that hostname to the Access app `ops-pc concierge`. The first user's route already exists.
4. Linger: if setup printed `sudo loginctl enable-linger <you>`, run it.
5. `ops-pc canvas login`, sign in to Canvas in the window, close it, then check with `ops-pc canvas probe`.
6. `ops-pc email setup-client` and paste the planner's client id and secret. The redirect URI above must be on that
   client, and gmail.readonly on its consent screen.
7. `ops-pc email login <label>` for each of this user's mailboxes (for the owner: `school` and `personal`).
8. The concierge's Access service token, if this user runs the concierge: `ops-pc concierge setup-token`
   ([docs/tunnel.md](docs/tunnel.md)).
9. Fill in `scholarships/criteria.md` and delete its TEMPLATE line. Until then the scout refuses to run.
10. `ops-pc speech setup-key` with an ElevenLabs API key, if you want to trial the hosted voice.

Machine-wide, once per PC (the first user): Kokoro (docker, [docs/tunnel.md](docs/tunnel.md)).

### Open owner blockers

- `./install.sh --lane personal` has not been run on this PC yet (it also does `ops-pc timers install` and linger).
- The concierge's AUD tag is not in `concierge.env` yet.
- `scholarships/criteria.md` is still the template.
- No ElevenLabs key yet (`ops-pc speech setup-key`).
- No Access service token for the concierge's person-only actions (`ops-pc concierge setup-token`). Until then,
  answer_question and create_job reply "not set up".
- The hub does not serve conversation routes yet, so history is per user, not shared between phone and website (a
  later hub part).

## Tests

`bash scripts/verify.sh` runs the typecheck and `node --test`; CI runs the same script. The tests use a fake Canvas (served pages, real Chromium), a fake hub that checks device signatures like the real one, a fake Google and Gmail, a stub `claude`, a fake `secret-tool`, fake Cloudflare Access keys (RS256 JWTs signed in the test), fake Kokoro and ElevenLabs servers and a fake `systemctl` and `loginctl` (the setup tests run two users with their own temp HOMEs). All fixtures are made up by hand. No real Canvas or mail content is in the repo.
