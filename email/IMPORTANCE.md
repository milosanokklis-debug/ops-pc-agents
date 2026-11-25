# What makes an email important

The email intake asks the model to apply this rule to each thread it keeps. Change this file to change the rule;
the next `ops-pc email run` uses it.

A thread is **important** when any of these hold:

1. **Scheduling a meeting.** Someone asks to meet, proposes times, or confirms, moves or cancels a meeting the owner
   is in.
2. **Must be done with priority.** It asks the owner to do something with a deadline in the next two weeks, or says
   it is urgent, final, or overdue.
3. **A question from a teacher.** A teacher, professor, advisor or school office asks the owner something directly.
4. **Ongoing correspondence the owner is part of.** The owner has written in the thread before (`owner_in_thread`
   is true) and the latest message is someone else's reply.

A thread is **not important** when it is a newsletter, a marketing or promotional mail, an automatic notification
the owner did not ask a question in, or a mass mailing, even when it mentions a date.

When unsure, mark it not important.

## Classes

Every thread gets exactly one class:

- `reply_owed`: someone is waiting for an answer from the owner.
- `deadline`: something must be done or handed in by a date; `due_at` is that date in UTC when the mail states one.
- `invite`: an invitation to a meeting or event (a calendar invite, or a mail asking the owner to attend).
- `ignore`: none of the above. Ignored threads make no task.
