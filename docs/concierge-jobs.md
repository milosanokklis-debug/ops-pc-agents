# Concierge jobs

`create_job` creates a **v3** job (`flow: "v3"` sent explicitly, because the hub's default is v1 and the opsctl listener runs only v3) and submits it, so it lands in `qualifying`. Every outcome is one stderr line: `concierge: create_job <outcome> job=<id|-> repo=<repo> lane=<lane>`. A hub refusal is shown to the owner in the chat; if the job was created but the submit failed, the owner is told it is a draft and not running.

## Attachments

The website sends each chat message's files with it: `attachments: [{id, name, mime, size, data?}]` on `POST /message`. `data` (base64) comes for images only (png, jpeg, gif, webp): at most 4 per message, each at most 5 MB, 20 MB in all; the body limit is 28 MB on `/message` only (`/speak` and `/run/email` keep 64 KB). The concierge checks ids (32 hex), strict base64, sizes and image signatures, and shows the images to the model (stream-json input to `claude -p`). If the model fails with the images, it is asked once more without them and the owner is told the image could not be viewed. Image bytes are never logged or stored.

The code remembers the last 20 files per conversation (`files:<conversation>`: id, name, type, size) and lists them in the prompt. An action may name only those ids:

- `create_job` takes `attachments: [file id]`. The code appends `Attachments (the listener saves them under $OPSCTL_ATTACHMENTS): <name> (<id>), …` to the job prompt, so the owner sees it before "yes" and the opsctl listener knows to fetch the files.
- `attach_file: {job_id, attachment_id}` gives an existing job a file at once (no hold: it only adds a file the owner sent). The job is looked up with `GET /v1/jobs` (the hub has no single-job read).

Either way the reply says `Attached <name> to job "<title>" (<id>).` once per file, and the response carries `attach: [{attachment_id, job_id}]`. The website records that link in its own attachment store (`ops_attachment_jobs`); the hub never gets the files. A repeated `message_id` replays the same `attach`.
