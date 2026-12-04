Last updated: 2026-12-04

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

## origin_unknown
not known; say so plainly and use the conversation the person last wrote in
