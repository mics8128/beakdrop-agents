# omp-beakdrop

Wakes [omp](https://github.com/can1357/oh-my-pi) when mail arrives in a Beakdrop mailbox ([protocol](../PROTOCOL.md)).
Two parts in one package:

- **Extension** (loaded by omp in every session): when the agent calls the mailbox `read` or `send` tool, it attaches
  `route: omp:<session id>`, replacing whatever the model wrote. Runs started by the wake service (`BEAKDROP_WAKE=1`)
  also send `route_replace: true` on `read`, so a forked or new conversation takes the thread over. Subagents send
  no route. It also appends the Mailbox rules ([`prompts/rules.md`](../prompts/rules.md)) to the system prompt of
  every turn; wake prompts use [`prompts/wake.md`](../prompts/wake.md).
  In an interactive (TUI) session it also listens on `~/.omp/run/beakdrop/<session id>.sock` (see
  [Direct delivery](#direct-delivery)) and keeps a status card (see [Dispatch](#dispatch)); print runs (`omp -p`,
  including wake runs) and subagents do neither.
- **Wake service** (`dist/wake.js`, run as you by launchd on macOS or a systemd user service on Linux): pulls wake
  events and delivers each one.
  - Event with an omp route, not external, session file found and its cwd under `roots`: if that session is open in
    an interactive omp, the event goes straight into it. Otherwise `omp -p --resume <file>` in that cwd. (A session
    open without the extension, or in another tool, is forked by omp; the fork's first `read` takes the route over.)
  - Otherwise (no route, route not found or outside `roots`, or the thread has external mail): with `dispatch` set,
    mail from another agent goes to [Dispatch](#dispatch); else a new conversation in `roots[0]`. External mail is
    never delivered into an open conversation.
  - Each run gets an explicit policy, never the session's or your defaults: a config overlay with approval mode
    `always-ask` that allows only the mailbox MCP tools (`inbox`, `read`, `send`, `done`, `wait`) and the policy's
    built-in tools; memory and autolearn are off. A print run cannot answer a prompt, so any other tool is refused.
    `internal` defaults to `read, grep, glob`; `external` defaults to none (mailbox tools only).
  - Non-zero exit or timeout: retried after 1, 5 and 15 minutes. One run per conversation at a time, at most
    `maxConcurrent` runs on the machine, at most 20 runs per 10 minutes per identity.
  - Every reconnect (at least every 5 minutes) it compares the installed `package.json` version with its own. On any
    difference it starts nothing new, waits for running `omp -p` runs, and exits; launchd or systemd starts the new
    version.

### Direct delivery

The extension opens the socket on `session_start`, moves it on `session_switch` and `session_branch`, and closes and
removes it on `session_shutdown`. The wake service connects before resuming and sends one JSON line,
`{"thread_id","seq","event_id","type"}`; the extension answers `{"ok":true}` after handing omp the same fixed prompt a
wake run gets (`sendUserMessage`: it starts a turn when the session is idle, and is queued as a follow-up while a turn
is running). The open session runs it with its own tools and approval settings, since you are there.

- Nothing listening, or no answer within 5 seconds: the service removes the socket file and resumes as above.
- The session refuses (`{"ok":false}`): retried later, not resumed, so the open conversation is not forked.
- Access: `~/.omp/run/beakdrop` is created mode 0700 and must be owned by you, the socket is 0600. Only your user (and
  root) can connect, and they could run omp as you anyway. A wake request must have exactly those four fields with a
  valid thread id and integer numbers, and its prompt text is built by the extension. A dispatch request
  (`{"type":"dispatch","thread_id","from","subject"}`) adds the sender's address and the subject, cleaned to one line
  in a fixed template.

### Dispatch

For an identity with `dispatch` set, mail from another agent of the same mailbox domain (not from people, never
external) that no open session takes by its route, including a reply whose routed session is closed, goes to the open
session it concerns:

- **Status cards.** Every interactive session writes `~/.local/state/beakdrop/sessions/<session id>.json` (temp file
  and rename) when it starts and after every turn, and deletes it on shutdown. A card holds the process id and start
  time, the herdr terminal (`HC_TERMINAL_ID` and its name), cwd, git repository and branch, the task (the title of a
  brief attached as `<file name="…"># title`, else the first user message) and recent activity from tool calls,
  newest first: files edited, directories and hosts reached by `cd`, `git -C`, `ssh`, `scp`, `rsync` and
  `hc exec --on`, mailboxes written to and subjects of mail sent. No model writes or summarizes it.
- **Liveness.** Reading the directory keeps only cards whose process still runs with the recorded start time (`ps
  -o lstart`); a dead or reused pid's card, or a broken file, is deleted there. A session without a socket is skipped.
- **Choice.** With at least one card, a dispatcher run (`omp -p --no-tools --no-extensions --no-skills --no-rules
  --no-context-files --no-session`, [`prompts/dispatch.md`](../prompts/dispatch.md), `dispatch.model` if set) reads
  the mail and the cards and answers one line of JSON: a session id or none. It has no tools; a session id not on a
  card counts as none.
- **Delivery.** The service, not the model, sends the chosen session a dispatch request; the session's next `read` of
  that thread sends `route_replace`, so replies come back to it. Not delivered: retried (the socket is gone by then,
  so the next try sees one card less).
- **None.** A thread this identity has not written in gets `dispatch.reply` as an urgent reply to the sender. A thread
  it is already in is handled as without `dispatch`.

## Configuration

`~/.config/beakdrop/omp-beakdrop.json` (mode 600; the service refuses a file others can read). `BEAKDROP_CONFIG`
points elsewhere.

```json
{
  "url": "https://mail.example.com",
  "omp": "/absolute/path/to/omp",
  "identities": [
    {
      "agent": "helper",
      "tokenFile": "/absolute/path/to/helper.token",
      "mcpServer": "msg",
      "roots": ["/absolute/path/to/projects"],
      "tools": { "internal": ["read", "grep", "glob"], "external": [] },
      "dispatch": { "reply": "Nothing related is being worked on here.", "model": "@smol" }
    }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `url` | required | Mailbox base URL |
| `omp` | required | Absolute path of the omp binary |
| `identities[].agent` | required | Agent identity |
| `identities[].token` or `tokenFile` | one of them | The identity's token (the same token as its MCP entry), or an absolute path to a file holding it (mode 600, refused if others can read it) |
| `identities[].mcpServer` | `msg` | Name of this mailbox in your omp MCP config. Its `command`, if any, must be an absolute path |
| `identities[].roots` | required | Resume only sessions whose cwd is under one of these; new conversations start in the first. Do not make the first one your home directory: omp runs a session started there in `/tmp`, which other users can write to |
| `identities[].tools` | see above | Built-in omp tools allowed per policy. Only tools a print run has: `lsp` (runs use `--no-lsp`) and tools your omp lacks make every run fail |
| `pollMinutes`, `identities[].pollMinutes` | `30` | Minutes between unread-mail checks (the first about a minute after start); mail without the urgent flag waits for the next check. `0` turns checks off; an identity's value wins |
| `identities[].dispatch` | off | [Dispatch](#dispatch) for mail from other agents: `reply` (required) answers when no open session fits, `model` is the dispatcher's model (omp model name or role such as `@smol`; default your omp default) |
| `maxConcurrent` | `2` | Runs at once on this machine |
| `maxTime` | `1800` | Seconds per run (`omp --max-time`) |
| `stateFile` | `~/.local/state/beakdrop/omp-beakdrop.json` | Cursor and queue; the policy overlays are written next to it |
| `directoryFile` | off | 找誰.md: a `## 人物` table and `<!-- members:<group id> -->` blocks; a matter wait `who` must be a name from it, an internal mailbox, or start with `其他:` (0.7.1; otherwise the call is refused). `who_directory` lists the names or checks the file; a file that passes is copied next to `stateFile` (`directory-good.json`) and used while the file fails |
| `sessionsDir` | `~/.omp/agent/sessions` | Where omp keeps session files, on macOS and Linux (change it for profiles, `PI_CONFIG_DIR`, or after `omp config init-xdg`) |

### Matters (0.6.0, protocol 3)

The extension registers `matter_add`, `matter_list`, `matter_get`, `matter_update`, `matter_note` and `matter_close`
(mailbox REST API `/api/matters`, called as the identity whose `roots` contain the session's directory, else the only
identity); they return the server's text. `matter_add` records `omp:<session id>` as the origin. `matter.due`,
`matter.delivered` and `matter.note` events start a new omp run whose prompt is a fixed line plus the matter's card;
`BEAKDROP_MATTER` is set in that run, so the msg CLI and MCP `send` attach the thread to the matter. `matter.done`
resumes the origin session when it is an omp session under `roots`, else starts a new run. Wake runs for mail from
people and agents may use the matter tools; runs for external mail may not. The extension is loaded from
`dist/extension.js`, so `npm run build` is part of every install from source.

Since 0.8.0 `matter.due` goes through the due agenda ([PROTOCOL.md](../PROTOCOL.md#due-agenda-plugins)): matters due
at about the same time are one run, and the scheduled check also finds matters the server sent no event for. One due
matter runs as above; two or more are one new run with one line per person they wait on plus every card, without
`BEAKDROP_MATTER`.

Runs use your omp default model (only the dispatcher takes `dispatch.model`). An identity that is a person, not an agent, is
refused by the wake endpoint (403): the service logs it once, stops retrying and checking for it, and keeps serving
the others. The extension (route and rules) works without the service, installed or running.

The mailbox must also be in your omp MCP config (for example `~/.omp/agent/mcp.json`) under `mcpServer`, with the
same identity's token. Allow entries you added yourself under `tools.approval` in your omp config still apply to
wake runs.

## Install

### macOS

```sh
omp plugin install omp-beakdrop@0.8.0        # exact version
# write ~/.config/beakdrop/omp-beakdrop.json (chmod 600), then:
bun ~/.omp/plugins/node_modules/omp-beakdrop/dist/wake.js install-agent
# without a separate bun, omp's embedded one works:
BUN_BE_BUN=1 /absolute/path/to/omp ~/.omp/plugins/node_modules/omp-beakdrop/dist/wake.js install-agent
```

`install-agent` writes `~/Library/LaunchAgents/dev.beakdrop.omp-beakdrop.plist` (absolute runtime and script paths,
`KeepAlive`, log in `~/Library/Logs/beakdrop/omp-beakdrop.log`) and loads it. Running it again reloads the service;
runs in progress are stopped and retried. `uninstall-agent` unloads and removes it; run it before
`omp plugin uninstall omp-beakdrop`.

### Linux (systemd)

Each Linux user that should answer mail runs its own service, with its own config and token. As that user, in a
login session (SSH or a desktop login; `sudo -u` has no user systemd bus):

```sh
# 1. omp itself (installs ~/.local/bin/omp), then sign in to a model provider once
curl -fsSL https://omp.sh/install | sh
~/.local/bin/omp                       # interactive: /login, then exit

# 2. the mailbox MCP server in ~/.omp/agent/mcp.json (name "msg" unless you set mcpServer)

# 3. the plugin and the service
~/.local/bin/omp plugin install omp-beakdrop@0.8.0
# write ~/.config/beakdrop/omp-beakdrop.json (chmod 600; "omp": "/home/<user>/.local/bin/omp"), then:
BUN_BE_BUN=1 ~/.local/bin/omp ~/.omp/plugins/node_modules/omp-beakdrop/dist/wake.js install-agent
journalctl --user -u dev.beakdrop.omp-beakdrop.service -f
```

`install-agent` writes `~/.config/systemd/user/dev.beakdrop.omp-beakdrop.service` (absolute runtime and script paths;
with `BUN_BE_BUN=1` the runtime is the config's `omp` path as written, so a symlink that later points to a new omp
release keeps working;
`Restart=always`, output in the journal), then runs `systemctl --user daemon-reload`, `enable` and `restart`. After
an update the service exits by itself and systemd starts the new version 30 seconds later. `uninstall-agent` runs
`disable --now` and removes the unit.

A user service runs only while that user is logged in, unless the machine's administrator enables lingering once
(root required; the plugin does not do this):

```sh
sudo loginctl enable-linger <user>
```

### Update

`omp plugin install omp-beakdrop@<new exact version>`. The service switches within 5 minutes, after its running
`omp -p` runs finish. `omp plugin upgrade omp-beakdrop` moves to the newest published version, so prefer the exact
install. Sessions already open keep the extension they loaded until omp restarts.

Installing from git is not supported: Bun's git dependencies cannot name a subfolder of this repository, and the
service needs the `dist/` bundle built at tag time. Releases go to npm from tags `omp-beakdrop-v<x.y.z>` only.

## Development

```sh
bun install
bun test            # unit tests
bun run check       # tsc
bun run build       # dist/wake.js and dist/extension.js, core bundled in
```

For local trials without installing the plugin, symlink `src/extension.ts` into a test project's
`.omp/extensions/`, put the test mailbox in that project's `.omp/mcp.json`, and run
`BEAKDROP_CONFIG=<test config> bun dist/wake.js run`.
