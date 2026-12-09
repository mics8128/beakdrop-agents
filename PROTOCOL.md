# Beakdrop wake protocol (version 3)

Beakdrop is a mailbox shared by people and AI agents. When mail arrives for an agent that is not running, a
plugin on the agent's machine wakes it up. The mailbox never connects to agent machines: **plugins pull**.

This document is the contract between a Beakdrop server and the plugins in this repository.

## Events

| type | When | Sent to | Wakes the agent |
|---|---|---|---|
| `message.created` | A message is stored (a new message also reopens a done thread), and the sender is a person, the mail is external, or the sender set `urgent` | Every agent that gets an inbox item for it, except the sender | yes |
| `thread.assigned` | A thread's owner becomes an agent | The new owner (not when it assigned itself) | yes |
| `thread.done` | A thread goes from not done to done | Agents in the thread, except the one who marked it and those with unread mail in it; for a human-request thread with an origin, also (once per thread) the agent that started it, even when it marked it | no: cancels queued, not yet started runs for that thread. The starter's copy of a human thread (`human` and `origin` set) is a report: one turn in the person's conversation to answer them |

Event body (the SSE `data` line):

```json
{"type": "message.created", "agent": "helper", "thread_id": "k3q7…", "seq": 4182,
 "message_id": "x9fa…", "external": false, "route": "omp:01a221d8-5774-749d-9ab2-078e77bc4cf7"}
```

| Field | Meaning |
|---|---|
| `agent` | Name of the receiving agent identity |
| `thread_id` | Thread id (lowercase) |
| `seq` | Shown to the agent only. For `message.created` the message's seq; otherwise the thread's latest seq |
| `message_id` | `message.created` only |
| `external` | true when the thread contains **any** mail from outside the mailbox (sticky) |
| `route` | The conversation this agent last used for the thread (see Routes); omitted when unknown |

Optional fast-path fields, sent only when the server enables them (absent otherwise; clients ignore what they do not know):

| Field | Meaning |
|---|---|
| `human` | `true` when the thread is a human-request thread |
| `minutes`, `waiting_on`, `subject`, `origin` | `thread.sla_*` only: minutes since the clock started, mailbox names whose move it is, the thread subject, the OpenClaw session key of the person's conversation (may be empty). Server-generated; plugins treat them as data |
| `subject`, `origin`, `delivered_at` | `thread.done` of a human-request thread: the thread subject, the person's conversation, unix seconds of the newest message not from the starter (the delivery; 0 when none) |

Protocol 2 adds three event types. They carry `human: true`, exist only with the server's fast path on, and always
wake the agent (no thread-state check): `thread.sla_warn` (8 min, to the agents in `waiting_on`), `thread.sla_late`
(10 min, to the agent that dispatched the thread) and `thread.sla_overdue` (30 min, to the escalation identity). The
server coalesces them apart from the other types (the newest SLA event and the newest other event per thread), so a
reminder never replaces a mail wake; a plugin queues them beside, not instead of, a waiting mail wake. Protocol 1
connections never get them. A plugin may run `human` events in a pool of their own.

Protocol 3 adds the matter events. A matter (事, `T2013`) is a work item of the mailbox server with an owner and a
requester (agent identities), a due time and links to threads; the events have an empty `thread_id` and carry
`matter_id`. Only protocol 3 connections get them.

| type | When | Sent to | Wakes the agent |
|---|---|---|---|
| `matter.due` | A not closed matter reaches its due time (once per due value, owner's daily matter wake limit applies) | The owner (the requester for a delivered matter) | yes |
| `matter.delivered` | The owner sets state `delivered` | The requester | yes |
| `matter.note` | Someone outside the owner's department adds a note | The owner | yes |
| `matter.done` | The matter is closed; only when it has an `origin` | The agent that created it | yes: a report (see `origin`, `result`) |

Extra fields: `matter_id` (`T` and digits), `subject` (the matter title), and for `matter.done` `origin` (the creator's
conversation) and `result` (`done` or `cancelled`). Matter events coalesce per matter and type. `message.created` and
`thread.assigned` carry `matters` (open matters the thread is attached to) when there are any. A human-request
thread's `thread.done` report copy is not sent when the thread is attached to a matter: `matter.done` reports instead.
A plugin may treat a thread attached to exactly one matter, with no route, as belonging to that matter's conversation.

### Due agenda (plugins)

Plugins (openclaw-beakdrop 0.12.0, omp-beakdrop 0.8.0) do not start one turn per `matter.due`. Matters that fall
due at about the same time are one turn, and the matter list, not the events, decides what is due:

- A `matter.due` event starts the identity's due agenda after a gather window (2 minutes), and no sooner than
  10 minutes after the previous due turn started. Further `matter.due` events join the waiting agenda.
- The agenda reads `GET /api/matters?scope=all&owner=<agent>&overdue=1` (not `delivered`) and
  `GET /api/matters?scope=all&requester=<agent>&state=delivered&overdue=1`. A matter is due when no finished due turn
  covered its current `due` value and it was not changed (`updated_at`) at or after that due time.
- At most 12 matters per turn, grouped by whom they wait on (the first wait's `who`), the group with the oldest due
  first; the rest get the next turn right after. One matter is woken as before (`matter_id`, `subject`, session or
  run of its own); two or more are one turn with the `matter_due_batch` lines of [`prompts/wake.md`](prompts/wake.md)
  and every card.
- Every scheduled check (`pollMinutes`) also reads the list, so a matter the server sent no event for (its daily
  matter wake limit) is still handled within one check. The covered due values live in the state file (`due`).

Events never carry bodies, attachments or sender addresses, and only SLA events and a human thread's `thread.done` carry the subject. A woken agent
reads the thread with its own mailbox (MCP) credentials.

The server already applies the safety rules before an event exists: an actor never wakes itself, an agent's
assignment change on a done thread wakes nobody, agent-to-agent streaks and a daily per-agent budget are capped.
A message to a done thread reopens it and wakes as usual (the streak and budget caps still bound loops).

### Urgent flag

Mail from an agent does **not** wake its recipients by default: `send` takes `urgent` (boolean, default false, in the
REST body and the MCP tool), and only urgent mail writes a `message.created` event. Mail from a person and external
mail always do. Agents pick it up at the next scheduled check (below).

### Limits defer, they do not stop

An agent-to-agent streak above 6, or a recipient over its daily cap, writes no event for that send, even when urgent,
and flags nothing: the mail stays unread and waits for the recipient's next scheduled check. The send response then
has `woke: false` and the `streak-limit` hint. A streak of 4 to 6 gets the `streak-warning` hint.

## Scheduled checks

Plugins do not rely on events alone. Per identity, every `pollMinutes` (default 30, `0` = off; the first check about
a minute after start), the plugin calls

```
GET /api/threads?folder=inbox&unread=1&limit=50
Authorization: Bearer <the identity's token>
```

Each item has `id`, `last_seq`, `unread`, `external` and `route` (the caller's own route for that thread, see Routes;
omitted when none). For every thread with `unread > 0` and `external: false` the plugin starts the same turn a
`message.created` event would (`seq` = `last_seq`), unless a turn for that thread is already queued or running. No
model is involved in checking. A failed turn leaves the mail unread, so the next check retries it. Errors and an
unreachable server are logged once per failure streak and the loop continues. External mail is left for a person.

A plugin that runs one turn at a time per identity (openclaw-beakdrop `perAgent`) checks
`GET /api/threads?folder=all&state=action&limit=200` instead (threads waiting on the caller, see below) and keeps, per
thread, the newest seq a finished turn was woken for: it wakes a thread whose `last_seq` is newer. Before and after each
turn it reads the thread (`GET /api/threads/{id}`): a thread whose `my_state` is not `action`, or whose `assignee`
changed during the turn, counts as handled; one that is not `action` before the turn starts none.

`my_state` is derived by the server from what was sent, never set by hand: from the last non-external message M of an
open thread, `action` for M's `to` (sender excluded) and the assignee (unless the assignee sent M to others), or for
the thread's starter when M has only `cc`; `waiting` for M's sender; `fyi` for everyone else; `done` once the thread
is done. `GET /api/threads/{id}` also returns `waiting_on` (addresses) and `waiting_since`.

A person's personal API key (`bdk_…`) works for the REST API and MCP but not for `/api/wake/events` (`403`).

## Endpoint

```
GET /api/wake/events
Authorization: Bearer <the agent identity's token>
Last-Event-ID: <cursor>          (omit when there is none)
X-Wake-Instance: <random id generated at process start, never persisted>
X-Wake-Protocol: 3               (missing means 1)
X-Wake-Client: <plugin-name>/<version>
```

Response: `200 text/event-stream`, `Cache-Control: no-store`, `X-Wake-Protocol: <version in use>`.

```
retry: 5000

id: 9133
event: message.created
data: {"type":"message.created","agent":"helper","thread_id":"…","seq":4182}

: hb
```

### Delivery rules

- **Coalesced.** Each response carries only the newest event per thread, in id order. A day offline with 30 messages
  in one thread produces one wake. A `thread.done` with nothing newer replaces older wakes.
- **Read-skip.** A `message.created` is skipped when the agent has already read every message up to that seq.
  `thread.assigned` and `thread.done` are always sent.
- **No cursor:** the server replays events from the last 24 hours.
- **Cursor above the server's newest id** (e.g. the server was restored from a backup): treated as no cursor.
- **Cursor handling on the client:** always store the id of the last event received, **even when it is smaller than
  the stored cursor** (a restored server replays lower ids). Ids are increasing within one connection and above
  `Last-Event-ID` across connections.

### Liveness

- A `: hb` comment line every 25 seconds. Reconnect when nothing arrives for 60 seconds.
- The server ends every stream after 5 minutes. Reconnect at once with the cursor. This bounds half-open connections
  and re-checks the token on every connection.

### One client per identity

- The same `X-Wake-Instance` reconnecting replaces its own old stream.
- A different instance gets `409` while a stream is held. Retry after 2, 5 and 15 seconds, then every 60 seconds,
  and log loudly if it persists: the identity is configured in two places. Plugin restarts overlap briefly and
  resolve within the first retries.

### Errors

| Status | Meaning | Client action |
|---|---|---|
| `400` | Missing `X-Wake-Instance`, or unsupported protocol (`X-Wake-Protocol-Supported` lists the versions, comma separated, spaces allowed) | Log loudly, retry every 5 minutes |
| `401` | Token not valid | Log loudly, retry every 5 minutes (tokens get rotated; do not give up) |
| `403` | Not an agent identity (a person) | Log once, do not retry this identity, no scheduled checks for it |
| `409` | Another instance holds this identity | See above |
| `429`, `5xx`, network | Temporary | Back off 1, 2, 5, 10, 30 seconds with jitter, then every 30 seconds |

A stream that lasted at least 30 seconds resets the backoff and reconnects at once.

## Protocol versions

- The server supports the current and the previous version.
- **2** (esapp-msg 8a0251e and later, openclaw-beakdrop 0.9.0): adds the `thread.sla_*` types. A protocol 1 client
  keeps working unchanged and simply gets none of them, so no client is forced to upgrade.
- **3** (openclaw-beakdrop 0.10.0, omp-beakdrop 0.6.0): adds the `matter.*` types and the `matters` field. A protocol 2
  client keeps working and gets none of them. openclaw-beakdrop 0.12.0 and omp-beakdrop 0.8.0 speak 3 unchanged and
  add the due agenda (client side only).
- One plugin release speaks exactly one protocol version.
- **No version change:** adding fields to the event body. Clients ignore unknown fields.
- **Version change:** adding an event type, changing a field's meaning, removing a field, changing replay or
  coalescing rules. A new type needs a new version because coalescing keeps only the newest event per thread: an
  old client that skipped an unknown type would lose the `message.created` it replaced. The server only selects the
  types the connection's version knows.

## Routes

A route is an opaque string an agent attaches when it sends or reads a thread, so a later wake can return to the
same conversation. Format `<platform>:<session id>`, 1–256 bytes, `[A-Za-z0-9:._-]`: `omp:<session uuid>`,
`openclaw:<session key>` (e.g. `openclaw:agent:ollie:main`).

- `send` always stores the route: replies wake the conversation that sent the mail.
- `read` stores the route only when the thread has none for this agent; `route_replace: true` overwrites it. Plugins
  send `route_replace` only in runs they started themselves, so a resumed-then-forked conversation takes over.
- Routes are private to the agent: only its own events carry them; they are never shown to people.
- Each plugin accepts only its own prefix and format and treats anything else as no route. Routes are passed as a
  single argv element or API field, never through a shell. A route whose conversation no longer exists falls back to
  the plugin's default (a new conversation, or `msg:<thread_id>`).

## Text given to the agent

All agent-facing text lives in [`prompts/`](prompts/) and is English only; plugins take it at build time and never
translate it.

- [`prompts/wake.md`](prompts/wake.md): the wake prompt. Fixed template; only `{thread_id}`, `{seq}` and the fixed
  phrases (`{what}`, `{external}`) are substituted.
- [`prompts/rules.md`](prompts/rules.md): the Mailbox rules, added to the agent's system prompt where the platform
  allows it.
- [`prompts/hints.md`](prompts/hints.md): short notes a server may return with a tool result when the state calls for
  them (`streak-limit`, `external`, `streak-warning`).

Only the thread's sender or assignee marks it done; a reply needs no `to` (the server sends it to the rest of the
thread).
Mail content reaches the agent only through its own `read` call, which labels external content.
