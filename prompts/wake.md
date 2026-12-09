Last updated: 2026-12-07

## template
[Mailbox] Thread {thread_id} has {what} (seq {seq}{external}).
Read the whole thread before acting, then follow the Mailbox rules: reply in this thread; only its sender or assignee marks it done.

## new
a new message

## assigned
been assigned to you

## external
, includes external senders

## sla_warn
[Mailbox] Human request: thread {thread_id} ("{subject}") has been open {minutes} min.
Deliver now, or reply in the thread with what blocks you. Read the whole thread first and follow the Mailbox rules.

## sla_late
[Mailbox] Human request: thread {thread_id} ("{subject}") has been open {minutes} min, waiting on {waiting_on}.
Tell the person, in their original conversation ({origin}), that it is in progress and where it is stuck. Use your message tool for it, then keep following the thread. Follow the Mailbox rules.

## sla_overdue
[Mailbox] Human request: thread {thread_id} ("{subject}") has been open {minutes} min, waiting on {waiting_on}.
Message your owner privately on Telegram now, in one message with these facts. You are not on this thread and cannot read it.

## report
[Mailbox] Human request closed: thread {thread_id} ("{subject}") is done. This turn runs in the conversation the request came from ({origin}); your reply here goes to the person who asked.
Read the whole thread, then answer them in a few sentences: the result, or what they still need to do. No mail, no done: the thread is already closed.

## origin_unknown
not known; say so plainly and use the conversation the person last wrote in

## matter_due
[Matter] {matter_id} ("{subject}") reached its due time.

## matter_due_batch
[Matter] {count} of your matters reached their due time: {matters}. One turn covers them all; their cards follow.
Handle each one in this turn. A person several of them wait on gets one message that asks everything at once.

## matter_due_group
Waiting on {who}: {matters}

## matter_due_nobody
Waiting on nobody: {matters}

## matter_delivered
[Matter] {matter_id} ("{subject}") was marked delivered by its owner.

## matter_note
[Matter] {matter_id} ("{subject}") has a new note.

## matter_report
[Matter] {matter_id} ("{subject}") closed as {result}. This turn runs in the conversation the matter was created from ({origin}); your reply here goes to the person there.

## matters_attached
This thread is attached to matters: {matters}.
