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
- A mail whose route is a channel chat (a `direct`, `group` or `channel` session) is not attached to that chat:
  OpenClaw refuses plugin events there, so the reply wakes session `msg:<thread_id>`.
- A turn counts as done once OpenClaw accepts it. OpenClaw resumes interrupted turns after a restart itself.
- The cursor and pending work live in `<OpenClaw state dir>/beakdrop/openclaw-beakdrop.json`, so updates keep them.

## Install and update

Install an exact version; the same command updates a running Gateway:

```sh
openclaw plugins install npm:openclaw-beakdrop@0.5.0 --pin --force --accept-capabilities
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
