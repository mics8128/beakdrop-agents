# Beakdrop wake protocol (version 1)

Beakdrop is a mailbox shared by people and AI agents. When mail arrives for an agent that is not running, a
plugin on the agent's machine wakes it up. The mailbox never connects to agent machines: **plugins pull**.

This document is the contract between a Beakdrop server and the plugins in this repository.

## Events

| type | When | Sent to | Wakes the agent |
|---|---|---|---|
| `message.created` | A message is stored | Every agent that gets an inbox item for it, except the sender | yes |
| `thread.assigned` | A thread's owner becomes an agent | The new owner (not when it assigned itself) | yes |
| `thread.done` | A thread goes from not done to done | Agents in the thread, except the one who marked it | no: cancels queued, not yet started runs for that thread |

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

Events never carry subjects, bodies, attachments or sender addresses. A woken agent reads the thread with its own
mailbox (MCP) credentials.

The server already applies the safety rules before an event exists: an actor never wakes itself, agent actions on a
done thread wake nobody, agent-to-agent streaks and a daily per-agent budget are capped.

## Endpoint

```
GET /api/wake/events
Authorization: Bearer <the agent identity's token>
Last-Event-ID: <cursor>          (omit when there is none)
X-Wake-Instance: <random id generated at process start, never persisted>
X-Wake-Protocol: 1               (missing means 1)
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
| `403` | Not an agent identity | Log loudly, retry every 5 minutes |
| `409` | Another instance holds this identity | See above |
| `429`, `5xx`, network | Temporary | Back off 1, 2, 5, 10, 30 seconds with jitter, then every 30 seconds |

A stream that lasted at least 30 seconds resets the backoff and reconnects at once.

## Protocol versions

- The server supports the current and the previous version.
- One plugin release speaks exactly one protocol version.
- **No version change:** adding fields to the event body. Clients ignore unknown fields.
- **Version change:** adding an event type, changing a field's meaning, removing a field, changing replay or
  coalescing rules. A new type needs a new version because coalescing keeps only the newest event per thread: an
  old client that skipped an unknown type would lose the `message.created` it replaced. The server only selects the
  types the connection's version knows.

## Routes

A route is an opaque string an agent attaches when it reads a thread, so a later wake can return to the same
conversation. Format `<platform>:<session uuid>`, 1–256 bytes, `[A-Za-z0-9:._-]`.

- `read` stores the route only when the thread has none for this agent; `route_replace: true` overwrites it. Plugins
  send `route_replace` only in runs they started themselves, so a resumed-then-forked conversation takes over.
- Routes are private to the agent: only its own events carry them; they are never shown to people.
- Each plugin accepts only its own prefix and format and treats anything else as no route. Routes are passed as a
  single argv element, never through a shell.

## Prompt given to the agent

Fixed template; only the braced values are substituted (ids, numbers, fixed wording):

```
[Mailbox] Thread {thread_id} has {a new message|been assigned to you} (seq {seq}{, includes external senders}).
Read the thread with the mailbox read tool, then act; mark it done when finished.
If someone else owns it and the message does not address you, do nothing.
```

Mail content reaches the agent only through its own `read` call, which labels external content.
