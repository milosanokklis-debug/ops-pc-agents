# ops-pc-agents

Feeds that run on the owner's PC and deliver tasks to the ops-hub. There are two:

- **canvas/** reads Canvas in a dedicated Chrome profile and makes one homework Task per assignment.
- **email/** reads each signed-in Gmail mailbox and makes an email Task for each thread worth acting on.

Both share **common/**, which holds the outbox, device key, hub delivery, secrets and model runner. Later agents get their own folders next to these (`scholarships/`, `concierge/`, `speech/`). None of them is built yet.

Requires Node 22.18 or newer, which runs the TypeScript sources directly. Run `npm install` once, then use `bin/ops-pc`.

## Commands

| Command | What it touches |
|---|---|
| `ops-pc device init [--force]` | Makes the repo's one device key (hub client, lane personal). The key goes to the keychain (service `ops-pc-agents`, account `device-key`), or to a 0600 file. Prints the public key and device name to register. Never touches ops-controller's `ops-hub` key. |
| `ops-pc device set <id> [--url <hub>]` | Writes the device id and hub URL to `~/.config/ops-pc-agents/config.json` (0600). |
| `ops-pc device show` | Reads the config and key. Prints the id, hub and public key. |
| `ops-pc canvas login` | Opens Chrome (headed) with the Canvas profile so the owner can sign in by hand. Saves the Canvas session cookies to `~/.local/share/ops-pc-agents/canvas-session.json` (0600). |
| `ops-pc canvas probe` | Opens the dashboard and one course read-only. Prints the shape of the JSON the pages loaded (paths, keys, counts; no values). Fails with a sign-in error if signed out. |
| `ops-pc canvas run --print` | Reads Canvas read-only and prints the Tasks with counts. Writes nothing and never calls the hub. |
| `ops-pc canvas run` | Reads Canvas and estimates new tasks (one `claude -p` call). Writes the outbox, then delivers. |
| `ops-pc canvas status` | Reads the outbox: last run, seen, delivered, pending, error. Never calls the hub. |
| `ops-pc email setup-client` | Reads the planner's Google client id and secret from stdin, without echo. Stores them in the keychain (account `google-client`) and never prints them. |
| `ops-pc email login <label>` | Google sign-in for one mailbox: prints the URL and listens on the loopback redirect. Stores the refresh token in the keychain (account `gmail:<label>`) and the label and address in `~/.config/ops-pc-agents/mailboxes.json` (0600). |
| `ops-pc email run --print` | Reads each mailbox (Gmail GET only) and classifies new threads (`claude -p`). Prints the kept threads with class and importance. Changes no cursor or known-thread state and never calls the hub. |
| `ops-pc email run` | As `--print`, then writes the outbox, moves each mailbox's cursor, marks replied tasks done and delivers. |
| `ops-pc email status` | Reads the outbox and prints one line per mailbox: last run, seen, delivered, pending, error. Never calls the hub. |

Local state lives outside the repo. The outbox, run history, cursors, known threads, estimate cache, Chrome profile and Canvas session are in `~/.local/share/ops-pc-agents/`. Settings are in `~/.config/ops-pc-agents/`. `OPS_PC_HOME` moves both, which the tests use.

## Delivery and the hub contract

`run` queues each Task in the SQLite outbox (`state.db`), then sends every pending row to `POST /d/v1/tasks/upsert`, signed with the device key. A row counts as delivered only when the hub answers 200.

If the hub refuses a body (4xx other than 401 or 403), that row stays pending with its error and delivery goes on. A network error, a 5xx, a 401 or a 403 stops delivery. The rows stay pending and go out on the next run. Resending is safe because the upsert is idempotent on `(source, source_id)`.

Upsert overwrites status, so the two feeds treat it differently:

- **Canvas** sends every assignment on every run: `done` if submitted, `open` otherwise.
- **Email** sends a thread once, on first sight. Its thread id is then known, so a task the owner closed is never reopened. A thread goes out again only to mark it `done`. That happens when the mailbox has sent a message in it after the task was created.

The Task fields follow the contract:

- **Canvas:** source `canvas`; source_id `<course_id>:<assignment_id>`; kind `homework`; due_at in UTC; estimate_min from the model, or null.
- **Email:** source `gmail`; source_id the thread id; kind `email`; url the Gmail thread link; meta `{sender, mailbox, class}`, plus `invite: true` for invites.

Lane is `personal` for both.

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

The child's environment has every `ANTHROPIC_*` and `CLAUDE_CODE_USE_*` variable removed. If the keychain holds a subscription token (secret-tool service `claude-code`, account `oauth-token`), it is passed to the child as `CLAUDE_CODE_OAUTH_TOKEN`. Otherwise the child uses the interactive Claude Code login.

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
| `OPS_PC_HUB_URL`, `OPS_PC_DEVICE_ID` | from `device set` |
| `OPS_PC_SECRET_STORE` | `auto` (keychain, else 0600 files); `keychain` or `file` force one |
| `OPS_PC_CANVAS_URL` | `https://champlain.instructure.com` |
| `OPS_PC_CANVAS_PROFILE`, `OPS_PC_BROWSER_CHANNEL`, `OPS_PC_TZ` | state dir profile, `chrome`, system zone |
| `OPS_PC_CLAUDE_BIN`, `OPS_PC_MODEL`, `OPS_PC_MODEL_TIMEOUT_MS` | `claude`, `sonnet`, 300000 |
| `OPS_PC_OAUTH_REDIRECT`, `OPS_PC_OAUTH_TIMEOUT_SEC`, `OPS_PC_NO_BROWSER` | `http://localhost:8740/oauth2callback`, 300, unset (opens the browser with xdg-open) |
| `OPS_PC_EMAIL_LOOKBACK_DAYS`, `OPS_PC_EMAIL_MAX_THREADS` | 7, 500 |
| `OPS_PC_GOOGLE_AUTH_URL`, `OPS_PC_GOOGLE_TOKEN_URL`, `OPS_PC_GMAIL_URL` | Google's (https only; tests point them at loopback fakes) |

## Owner steps (once)

1. `ops-pc device init`, register the public key at the hub (lane personal), then `ops-pc device set <id>`.
2. `ops-pc canvas login`, sign in to Canvas in the window, close it, then check with `ops-pc canvas probe`.
3. `ops-pc email setup-client` and paste the planner's client id and secret. The redirect URI above must be on that client, and gmail.readonly on its consent screen.
4. `ops-pc email login school` and `ops-pc email login personal`, signing in with each mailbox.

## Tests

`bash scripts/verify.sh` runs the typecheck and `node --test`; CI runs the same script. The tests use a fake Canvas (served pages, real Chromium), a fake hub that checks device signatures like the real one, a fake Google and Gmail, a stub `claude` and a fake `secret-tool`. All fixtures are made up by hand. No real Canvas or mail content is in the repo.
