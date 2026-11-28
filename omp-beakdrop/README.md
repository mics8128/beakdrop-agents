# omp-beakdrop

Wakes [omp](https://github.com/can1357/oh-my-pi) when mail arrives in a Beakdrop mailbox ([protocol](../PROTOCOL.md)).
Two parts in one package:

- **Extension** (loaded by omp in every session): when the agent calls the mailbox `read` or `send` tool, it attaches
  `route: omp:<session id>`, replacing whatever the model wrote. Runs started by the wake service (`BEAKDROP_WAKE=1`)
  also send `route_replace: true` on `read`, so a forked or new conversation takes the thread over. Subagents send
  no route.
- **Wake service** (`dist/wake.js`, run by launchd as you): pulls wake events and starts one `omp -p` run per event.
  - Event with an omp route, not external, session file found and its cwd under `roots`: `omp -p --resume <file>`
    in that cwd. If that session is open elsewhere, omp forks it; the fork's first `read` takes the route over.
  - Otherwise (no route, route not found or outside `roots`, or the thread has external mail): a new conversation in
    `roots[0]`.
  - Each run gets an explicit policy, never the session's or your defaults: a config overlay with approval mode
    `always-ask` that allows only the mailbox MCP tools (`inbox`, `read`, `send`, `done`, `wait`) and the policy's
    built-in tools; memory and autolearn are off. A print run cannot answer a prompt, so any other tool is refused.
    `internal` defaults to `read, grep, glob`; `external` defaults to none (mailbox tools only).
  - Non-zero exit or timeout: retried after 1, 5 and 15 minutes. One run per conversation at a time, at most
    `maxConcurrent` runs on the machine, at most 20 runs per 10 minutes per identity.
  - Every reconnect (at least every 5 minutes) it compares the installed `package.json` version with its own. On any
    difference it starts nothing new, waits for running `omp -p` runs, and exits; launchd starts the new version.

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
      "token": "<this identity's mailbox token>",
      "mcpServer": "msg",
      "roots": ["/absolute/path/to/projects"],
      "tools": { "internal": ["read", "grep", "glob"], "external": [] }
    }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `url` | required | Mailbox base URL |
| `omp` | required | Absolute path of the omp binary |
| `identities[].agent`, `token` | required | Agent identity and its token (the same token as its MCP entry) |
| `identities[].mcpServer` | `msg` | Name of this mailbox in your omp MCP config. Its `command`, if any, must be an absolute path |
| `identities[].roots` | required | Resume only sessions whose cwd is under one of these; new conversations start in the first |
| `identities[].tools` | see above | Built-in omp tools allowed per policy |
| `maxConcurrent` | `2` | Runs at once on this machine |
| `maxTime` | `1800` | Seconds per run (`omp --max-time`) |
| `stateFile` | `~/.local/state/beakdrop/omp-beakdrop.json` | Cursor and queue; the policy overlays are written next to it |
| `sessionsDir` | `~/.omp/agent/sessions` | Where omp keeps session files (change it for profiles or XDG layouts) |

The mailbox must also be in your omp MCP config (for example `~/.omp/agent/mcp.json`) under `mcpServer`, with the
same identity's token. Allow entries you added yourself under `tools.approval` in your omp config still apply to
wake runs.

## Install

```sh
omp plugin install omp-beakdrop@0.1.0        # exact version
# write ~/.config/beakdrop/omp-beakdrop.json (chmod 600), then:
bun ~/.omp/plugins/node_modules/omp-beakdrop/dist/wake.js install-agent
# without a separate bun, omp's embedded one works:
BUN_BE_BUN=1 /absolute/path/to/omp ~/.omp/plugins/node_modules/omp-beakdrop/dist/wake.js install-agent
```

`install-agent` writes `~/Library/LaunchAgents/dev.beakdrop.omp-beakdrop.plist` (absolute runtime and script paths,
`KeepAlive`, log in `~/Library/Logs/beakdrop/omp-beakdrop.log`) and loads it. Running it again reloads the service;
runs in progress are stopped and retried. `uninstall-agent` unloads and removes it; run it before
`omp plugin uninstall omp-beakdrop`.

Update: `omp plugin install omp-beakdrop@<new exact version>`. The service switches within 5 minutes, after its
running `omp -p` runs finish. `omp plugin upgrade omp-beakdrop` moves to the newest published version, so prefer
the exact install.

Installing from git is not supported: Bun's git dependencies cannot name a subfolder of this repository, and the
service needs the `dist/` bundle built at tag time. Releases go to npm from tags `omp-beakdrop-v<x.y.z>` only.

## Development

```sh
bun install
bun test            # unit tests
bun run check       # tsc
bun run build       # dist/wake.js, core bundled in
```

For local trials without installing the plugin, symlink `src/extension.ts` into a test project's
`.omp/extensions/`, put the test mailbox in that project's `.omp/mcp.json`, and run
`BEAKDROP_CONFIG=<test config> bun dist/wake.js run`.

## Later

- Deliver straight into an open interactive conversation (a per-session Unix socket in the extension) instead of
  resuming, which today forks a session that is open elsewhere.
