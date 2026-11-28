# Concierge jobs

`create_job` creates a **v3** job (`flow: "v3"` sent explicitly, because the hub's default is v1 and the opsctl listener runs only v3) and submits it, so it lands in `qualifying`. Every outcome is one stderr line: `concierge: create_job <outcome> job=<id|-> repo=<repo> lane=<lane>`. A hub refusal is shown to the owner in the chat; if the job was created but the submit failed, the owner is told it is a draft and not running.

## Moving the stuck v1 job (03d9a56f-30d5-4121-8efa-b5fb6dd43d8a)
The hub has no route to cancel a job or change its flow, so this needs one D1 statement, run by the owner or devops (not by the concierge). Move it to the listener's first stage:

    wrangler d1 execute ops-hub --remote --command "UPDATE jobs SET flow='v3', state='qualifying', claimed_by=NULL, lease_expires_at=NULL, attempts=0 WHERE id='03d9a56f-30d5-4121-8efa-b5fb6dd43d8a' AND flow='v1' AND state='ready'"

Or retire it and re-ask the concierge: same command with `SET state='dead'`.

ops-hub's default flow (`POST /v1/jobs` without `flow` gives v1) should change to v3 once v1 has no users.
