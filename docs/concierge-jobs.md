# Concierge jobs

`create_job` creates a **v3** job (`flow: "v3"` sent explicitly, because the hub's default is v1 and the opsctl listener runs only v3) and submits it, so it lands in `qualifying`. Every outcome is one stderr line: `concierge: create_job <outcome> job=<id|-> repo=<repo> lane=<lane>`. A hub refusal is shown to the owner in the chat; if the job was created but the submit failed, the owner is told it is a draft and not running.
