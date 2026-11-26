# Tunnel, Access apps and service tokens (owner steps)

The concierge (`127.0.0.1:8788`) and Kokoro (`127.0.0.1:8880`) are reached from the website and the phone through a
Cloudflare Tunnel on this PC. Both hostnames sit behind Cloudflare Access. The concierge also checks the Access JWT
itself and refuses every request without a valid one, so it is never open even if Access is misconfigured.

The feeds (Canvas, email, scout) do not use the tunnel. They call the hub directly and keep working when it is stopped.

Below, `<domain>` is the owner's zone (the hub is `hub.<domain>`) and `<team>` is the Zero Trust team name
(`<team>.cloudflareaccess.com`).

## 1. Kokoro on the PC

Run Kokoro-FastAPI on loopback only. The CPU image (see the project's README for the current tag) is:

```
docker run -d --name kokoro --restart unless-stopped -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest
```

Check: `ops-pc speech engine kokoro && ops-pc speech say "hello"` saves an mp3 and `ops-pc speech status` shows `ok`.

## 2. The tunnel

If the PC has no tunnel yet:

```
cloudflared tunnel login
cloudflared tunnel create ops-pc
cloudflared tunnel route dns ops-pc concierge.<domain>
cloudflared tunnel route dns ops-pc tts.<domain>
```

`~/.cloudflared/config.yml` (an existing tunnel: add only the two hostname entries above its catch-all):

```yaml
tunnel: <tunnel id from `cloudflared tunnel list`>
credentials-file: /home/<user>/.cloudflared/<tunnel id>.json
ingress:
  - hostname: concierge.<domain>
    service: http://127.0.0.1:8788
  - hostname: tts.<domain>
    service: http://127.0.0.1:8880
  - service: http_status:404
```

Run it as a user service: `cloudflared service install` (system) or a user unit running
`cloudflared tunnel run ops-pc`. Check with `cloudflared tunnel info ops-pc`.

## 3. Access applications

In the Zero Trust dashboard: Access → Applications → Add an application → Self-hosted. Make two:

| Application | Hostname | Policies |
|---|---|---|
| ops-pc concierge | `concierge.<domain>` | Allow: emails = the owner's address. Service Auth: the service token `planner-concierge` (step 4). |
| ops-pc tts | `tts.<domain>` | Same two policies. |

After saving the concierge app, copy its **Application Audience (AUD) Tag** from the app's overview. The concierge
needs it.

## 4. Service tokens

Access → Service credentials → Service Tokens → Create:

- `planner-concierge`: used by the website to call `concierge.<domain>` (and `tts.<domain>`) without a browser login.
  It sends `CF-Access-Client-Id` and `CF-Access-Client-Secret`; Access turns them into the JWT the concierge checks.
  Put it in the website's `.env` (`CONCIERGE_ACCESS_CLIENT_ID` and `_SECRET`), never in a repo. The website calls the
  hub with its own, existing token `ops-hub-smoke`, not this one.
- `ops-pc-concierge`: used by the concierge itself for the hub's person-only routes (create a job, answer a question).
  It must be allowed by the hub's Access app (`hub.<domain>`, a Service Auth policy for this token). Store it on the
  PC (the secret is shown once):

  ```
  read -r ID; read -rs SECRET; printf '%s\n%s\n' "$ID" "$SECRET" | ops-pc concierge setup-token
  ```

## 5. Run the concierge

`~/.config/systemd/user/ops-pc-concierge.service`:

```ini
[Unit]
Description=ops-pc concierge (loopback; reached through the tunnel)

[Service]
Environment=OPS_PC_ACCESS_TEAM=<team>
Environment=OPS_PC_CONCIERGE_AUD=<AUD tag from step 3>
ExecStart=<repo>/bin/ops-pc concierge serve
Restart=on-failure

[Install]
WantedBy=default.target
```

Then `systemctl --user daemon-reload && systemctl --user enable --now ops-pc-concierge.service`, and once
`loginctl enable-linger $USER` (also needed for the feed timers).

## 6. Check

- `ops-pc concierge status` shows the team, the AUD and `access token: set`.
- `curl -i https://concierge.<domain>/message` without credentials gets Access's login page or 403. On the PC,
  `curl -i -X POST http://127.0.0.1:8788/message` gets 401: the concierge refuses it too.
- With the website's token:
  `curl -s -X POST https://concierge.<domain>/message -H "CF-Access-Client-Id: …" -H "CF-Access-Client-Secret: …" -H 'content-type: application/json' -d '{"conversation_id":"test","text":"What needs to be done today?"}'`
  returns `{"reply": …}` listing today's open tasks. An optional `message_id` makes a retry return the stored reply
  instead of running again.
- `POST /speak` with `{"text": "hello"}` (same headers) returns audio (`audio/mpeg`) from the engine chosen with
  `ops-pc speech engine`, or from the body's `speech_engine` (`kokoro`, `elevenlabs` or `hosted`, the website's name for
  elevenlabs) for that call; any other value is 400; 503 `speech_unavailable` when the engine is down.
- Stop the tunnel (`systemctl stop cloudflared` or the user unit) and run `ops-pc canvas run`: the feed still delivers.
