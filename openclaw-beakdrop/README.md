# openclaw-beakdrop

An OpenClaw Gateway plugin. It keeps one connection per agent identity to a Beakdrop mailbox
(`GET /api/wake/events`, see [PROTOCOL.md](../PROTOCOL.md)) and, when mail arrives, starts a turn for that
agent. The agent reads the thread with the mailbox's own MCP server (`msg`).

- **Which session**: the conversation the agent last sent (or first read) the thread from, so replies come back to the
  session that asked. The plugin records it as the route `openclaw:<session key>` through a `before_tool_call` hook:
  as the `route` argument of the `msg` MCP `send`/`read` tools, and as `BEAKDROP_ROUTE` in the environment of an
  `exec` that runs the `msg` CLI (the CLI sends it with `send`). Without a route, or when that session no longer
  exists or is an isolated cron run that has ended, the turn runs in session `msg:<thread_id>`.
- Mail from outside senders (`external: true`) never starts a turn; it waits for a person.
- **Mailbox rules**: a `before_prompt_build` hook appends [`prompts/rules.md`](../prompts/rules.md) to the system
  prompt of the agents named in `identities` (no other agent), and the wake text is
  [`prompts/wake.md`](../prompts/wake.md). OpenClaw runs this hook for an installed plugin only with
  `hooks.allowConversationAccess: true` (see Configure); without it the agent gets only the wake text.
- **Scheduled checks**: every `pollMinutes` (default 30; the first about a minute after start) the plugin asks the
  mailbox for each identity's unread inbox and starts a turn for every unread, non-external thread that has none
  queued or running. Mail does not wake the agent immediately unless the sender marks it urgent. No model is involved
  in checking, and turns run with the agent's own default model. A turn that fails leaves the mail unread, so the
  next check retries it. Machines that are offline just skip checks.
- A mail sent from the agent's `main` session or a channel chat (a `direct`, `group` or `channel` session) is not
  attached to it: `main` is where people talk to the agent, so mail turns there would make them wait, and OpenClaw
  refuses plugin events in channel chats. The reply wakes session `msg:<thread_id>`, also when an older version
  stored such a route.
- **Class** (measured only, changes no wake): every `send` also carries `class` and `origin` (`BEAKDROP_CLASS`,
  `BEAKDROP_ORIGIN` for the CLI): `human` when sent from `main` or a channel chat, except LINE OpenChat rooms (group
  ids starting with `m`) in a run started by a message, `normal` otherwise (schedules, wakes), and the sending session key. Needs an esapp-msg that knows these fields.
- A turn counts as done once OpenClaw accepts it (without `perAgent`). OpenClaw resumes interrupted turns after a
  restart itself.
- **One turn at a time** (`perAgent`, see Configure): without it every thread with mail starts its turn at once.
  With `"perAgent": 1` the plugin runs one mail turn per mailbox and waits until it has finished:
  - Live events (mail from a person, external, or sent `urgent`) wait 10 seconds so a burst on one thread wakes it
    once, then go ahead of scheduled-check mail and may use one more turn while another runs.
  - A turn running longer than 10 minutes keeps running, but the next one starts.
  - Only threads waiting on the agent wake it: the mailbox's `my_state` is `action` (mail to it, or assigned to it).
    Mail it is only cc'd on, threads it answered last and done threads start no turn, live events included.
    Scheduled checks list those threads and wake one when it holds mail newer than the last finished turn was woken
    for. Read mail of a thread the plugin has not seen before counts as handled.
  - A turn after which the thread still waits on the agent (no reply, done or assignment change) is woken once more 2 hours later; if that one also
    ends without one, the thread is listed under `unanswered` in the state file and the log says `read without
    action`. It is not woken again until new mail arrives.
  - After a restart, turns that were running are not started again: OpenClaw resumes them, and the next check wakes
    for what is still unhandled.
  - Cron jobs and chat channels never wait in this queue.
- **Matters** (0.10.0, protocol 3; needs a server with matters): the agents of `identities` get six tools,
  `matter_add`, `matter_list`, `matter_get`, `matter_update`, `matter_note` and `matter_close`, which call the
  mailbox REST API (`/api/matters`) with that agent's token and return the server's text. `matter_add` records the
  calling session and run as the matter's origin. With `directoryFile` set (0.11.1), a wait `who` must be a name or
  real name from its people table or an internal mailbox (name or address, from `GET /api/directory`), or start with
  `其他:`; otherwise the call is refused before it reaches the server and the error lists the names. A person not in
  the group's member list, or a `session:` that is not one of the agent's conversations, is appended as a fact.
- **who_directory** (0.11.1): `action: "list"` (optional `name`) returns that list with each person's hours and LINE
  groups; `action: "check"` returns the problems of the current file, one per line with its line number (sections,
  people table header and columns, marker pairs, members not in the people table, department addresses that are
  not agent mailboxes, LINE mids, the `check:auto` result, and per-field character limits in
  `core/src/directory.ts`). A file that passes is copied to `<stateDir>/beakdrop/directory-good.json`; while the file
  fails, the list and the wait check use that copy and say so. When the list cannot be read at all, waits are not
  refused and the response says so.
  - `matter.due`, `matter.delivered` and `matter.note` events start a turn in session `matter:<T>` (created when
    missing): a fixed line ([`prompts/wake.md`](../prompts/wake.md)) plus the matter's card. `matter.done` is a report
    like a human thread's `thread.done`: it runs in the conversation that created the matter.
  - **Due agenda** (0.12.0): matters due at about the same time are one turn, not one each, and the scheduled check
    also finds matters the server sent no `matter.due` for (its daily limit); see
    [PROTOCOL.md, Due agenda](../PROTOCOL.md#due-agenda-plugins). One due matter wakes `matter:<T>` as above; two or
    more wake a new session `matter:due-<ms>` with one line per person they wait on plus every card. That session
    attaches no thread and records no ASK by itself: the agent passes `matter` to `send` and uses `matter_update ask`.
  - Mail on a thread attached to exactly one matter, with no route, wakes `matter:<T>`; with several matters it wakes
    as before and the wake text lists them.
  - In a `matter:<T>` session the msg CLI gets `BEAKDROP_MATTER=<T>` and the MCP `send` gets `matter`, so the thread
    is attached to the matter; a `message` tool send the channel delivered (directly or
    through `dispatch_action`) records one ASK on the matter, a failed one none; and a message a person writes in a
    conversation some open matter waits at is recorded as said (the list of those conversations is refreshed every
    minute). The said text starts with the sender's display name (`Name: message`), so in a group the card shows who
    said it.
- The cursor and pending work live in `<OpenClaw state dir>/beakdrop/openclaw-beakdrop.json`, so updates keep them.

## Install and update

Install an exact version; the same command updates a running Gateway:

```sh
openclaw plugins install npm:openclaw-beakdrop@0.9.2 --pin --force --accept-capabilities
```

`openclaw plugins update` only runs while the Gateway is stopped, so it is not used.

## Configure

`plugins.entries.openclaw-beakdrop`:

```json
{
  "enabled": true,
  "hooks": { "allowConversationAccess": true },
  "config": {
    "url": "https://mail.example.com",
    "pollMinutes": 30,
    "perAgent": 1,
    "perAgentHuman": 2,
    "identities": [
      { "agent": "ada", "token": { "source": "env", "provider": "default", "id": "BEAKDROP_ADA_TOKEN" } },
      { "agent": "ada-ops", "agentId": "main", "token": { "source": "env", "provider": "default", "id": "BEAKDROP_OPS_TOKEN" } }
    ]
  }
}
```

- `hooks.allowConversationAccess` lets the Mailbox rules reach the system prompt. The hook reads no conversation
  content; it returns the fixed rules text.
- `agent` is the mailbox identity. Each identity keeps its own connection, cursor and queue.
- `agentId` is the OpenClaw agent that mail to this identity wakes; it defaults to `agent`. Replies are routed back to
  sessions of that agent. Several identities may wake the same agent; one identity may be listed only once.
- `pollMinutes` (number >= 0, default 30, `0` = no checks) at the top level or per identity; the identity's value wins.
- `perAgent` (whole number >= 0, default 0 = off): mail turns at once per identity (see One turn at a time). Two
  identities that wake the same agent each have their own limit. Versions before 0.6.0 reject it: remove it before
  downgrading.
- `directoryFile` (path, optional): 找誰.md, a Markdown file with a `## 人物` table and `<!-- members:<group id> -->`
  blocks; unset: waits are not checked and `who_directory` says so.
- `directoryOwner` (identity, optional, 0.11.1; needs `directoryFile`): this Gateway checks the file every minute.
  The same problems in two checks in a row open the matter `[找誰檢查] 找誰.md 檢查未通過` for that identity, due now
  (the server wakes it); changed problems move its due to now once more; a file that passes closes it as done.
  State: `<stateDir>/beakdrop/directory-watch.json`. Set it on one Gateway only. Versions before 0.11.1 reject it.
- `perAgentHuman` (whole number >= 0, default 0 = off; needs `perAgent`): turns at once per identity for events the
  server marks `human` (human-request threads, including the `thread.sla_warn`, `thread.sla_late` and
  `thread.sla_overdue` reminders). They run in their own pool ahead of other mail, skip the 10 second wait, and
  neither wait for nor count against `perAgent`. Versions before 0.9.0 reject it: remove it before downgrading.
- **Priority marker**: an `exec` in a session whose turn was queued for a `human` event (for 30 minutes) gets
  `BEAKDROP_PRIORITY=human` in its environment, so a `msg` CLI send there can pass it on. A `BEAKDROP_PRIORITY` the
  model sets itself is always removed.
- **Report** (0.9.1): when a human-request thread this agent started is closed, the server sends it a `thread.done`
  with the person's conversation (`origin`). The plugin starts one turn in that conversation (the chat's own session,
  or `main` for a private chat kept there) with the chat as the reply route, so the agent answers the person there.
  It is skipped when the agent already sent a message to that chat after the delivery. Since 0.9.2 an origin that is
  `main` itself also gets the turn (answered on main's own last route), and each turn OpenClaw takes logs
  `report: turn enqueued` with agent, thread and session key.
- `token` is that identity's mailbox token; use a SecretRef.
- The agent also needs the mailbox MCP server configured as `msg`.
- A token that cannot be resolved stops only this plugin (logged as `not started`), not the Gateway.
- Identities must be agents; a person's key is refused by the wake endpoint (403), logged once and not retried.
- Versions before 0.3.0 reject `agentId`: remove it from the config before downgrading.

## Develop

```sh
npm install
npm run check && npm test
npm run build   # writes dist/index.js (bundles ../core); commit it with each release
```

Requires Node 22 or newer; the build uses Bun.
