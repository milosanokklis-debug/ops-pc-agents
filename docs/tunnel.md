# Tunnel, Access apps and service tokens (owner steps)

Each OS user's concierge listens on loopback only, on that user's port: `127.0.0.1:8788` for the PC's first user and
the port `./install.sh --user-only` picked for any other user (setup prints it; `ops-pc concierge status` shows it).
Kokoro (`127.0.0.1:8880`) is machine-wide: the PC's first user runs it once. The website and the phone reach both
through the PC's Cloudflare Tunnel, behind Cloudflare Access. The concierge also checks the Access JWT itself and
refuses every request without a valid one, so it is never open even if Access is misconfigured.

The feeds (Canvas, email, scout) do not use the tunnel. They call the hub directly and keep working when it is down.

## What already exists (2026-11-25)

The tunnels are managed in the Cloudflare dashboard. There is nothing to create on the PC and no local cloudflared
config to edit.

| PC | Tunnel | Routes | Access apps |
|---|---|---|---|
| this PC (zeepo) | `ssh connectoion` | `concierge.milovonklis.cc → http://localhost:8788`, `tts.milovonklis.cc → http://localhost:8880` (DNS done) | `ops-pc concierge`, `ops-pc tts` (owner policy) |
| the work PC | `shab-work-pc` | none for ops-pc yet | none |

The Zero Trust team is `little-heart-1c6e` (`little-heart-1c6e.cloudflareaccess.com`).

So the owner's concierge needs no tunnel step: `concierge.milovonklis.cc` already points at port 8788.

## A second user's concierge

`./install.sh --user-only --lane <lane>` gives the new user their own port and the hostname
`concierge-<user>.milovonklis.cc`, and prints these two steps as `next:` lines:

1. Route: in the Cloudflare dashboard, Networking → Tunnels → `ssh connectoion` (on the work PC: `shab-work-pc`) →
   Routes → add a published application route: hostname `concierge-<user>.milovonklis.cc`, service
   `http://localhost:<port>` (the port setup printed). The dashboard adds the DNS record.
2. Access: add `concierge-<user>.milovonklis.cc` to the Access app `ops-pc concierge` (its AUD tag stays the same), or
   make that user their own self-hosted app with the same two policies (below) and use its AUD tag.

Kokoro and `tts.milovonklis.cc` stay with the PC's first user; a second user needs no tts route.

## The concierge's settings (per user)

Setup writes this user's systemd unit `~/.config/systemd/user/ops-pc-concierge.service` and a settings file
`~/.config/ops-pc-agents/concierge.env` (0600; not secrets):

```
OPS_PC_ACCESS_TEAM=little-heart-1c6e
OPS_PC_CONCIERGE_AUD=
```

Put the concierge app's **Application Audience (AUD) Tag** (Zero Trust → Access → Applications → `ops-pc concierge` →
overview) after `OPS_PC_CONCIERGE_AUD=`, then run `./install.sh --lane <lane>` again: it enables and starts the
service. Until both values are set, the service stays off, because the concierge refuses to start without them.

A concierge unit written by hand earlier (one without the `# Written by ops-pc setup` line) is never overwritten:
setup asks you to move its two `Environment=` values into `concierge.env` and delete it.

## Access app policies

Both apps (`ops-pc concierge`, `ops-pc tts`) and any per-user concierge app have the same two policies:

- Allow: emails = the owner's address.
- Service Auth: the service token `planner-concierge` (below).

## Service tokens

Access → Service credentials → Service Tokens. Both tokens are per PC owner, not per OS user:

- `planner-concierge`: used by the website to call the concierge and `tts.milovonklis.cc` without a browser login.
  It sends `CF-Access-Client-Id` and `CF-Access-Client-Secret`; Access turns them into the JWT the concierge checks.
  Put it in the website's `.env` (`CONCIERGE_ACCESS_CLIENT_ID` and `_SECRET`), never in a repo. The website calls the
  hub with its own, existing token `ops-hub-smoke`, not this one.
- `ops-pc-concierge`: used by the concierge itself for the hub's person-only routes (create a job, answer a question).
  It must be allowed by the hub's Access app (a Service Auth policy for this token). Store it as each user that runs
  a concierge (it goes to that user's keychain; the secret is shown once):

  ```
  read -r ID; read -rs SECRET; printf '%s\n%s\n' "$ID" "$SECRET" | ops-pc concierge setup-token
  ```

## Kokoro on the PC (first user, once)

Run Kokoro-FastAPI on loopback only. The CPU image (see the project's README for the current tag) is:

```
docker run -d --name kokoro --restart unless-stopped -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest
```

Check: `ops-pc speech engine kokoro && ops-pc speech say "hello"` saves an mp3 and `ops-pc speech status` shows `ok`.

## Check

- `ops-pc concierge status` shows the team, the AUD, `access token: set` and this user's port.
- `systemctl --user status ops-pc-concierge` is active.
- `curl -i https://<your concierge hostname>/message` without credentials gets Access's login page or 403. On the PC,
  `curl -i -X POST http://127.0.0.1:<port>/message` gets 401: the concierge refuses it too.
- With the website's token:
  `curl -s -X POST https://<your concierge hostname>/message -H "CF-Access-Client-Id: …" -H "CF-Access-Client-Secret: …" -H 'content-type: application/json' -d '{"conversation_id":"test","text":"What needs to be done today?"}'`
  returns `{"reply": …}` listing today's open tasks. An optional `message_id` makes a retry return the stored reply
  instead of running again.
- `POST /speak` with `{"text": "hello"}` (same headers) returns audio (`audio/mpeg`) from the engine chosen with
  `ops-pc speech engine`, or from the body's `speech_engine` (`kokoro`, `elevenlabs` or `hosted`, the website's name for
  elevenlabs) for that call; any other value is 400; 503 `speech_unavailable` when the engine is down.
- Stop the concierge (`systemctl --user stop ops-pc-concierge`) and run `ops-pc canvas run`: the feed still delivers.
