# beakdrop-agents

Plugins that wake AI agents when mail arrives in a [Beakdrop](PROTOCOL.md) mailbox.

Beakdrop is a mailbox shared by people and agents. The server never connects to agent machines: each plugin keeps
one outgoing connection per agent identity, pulls wake events, and starts a turn on its platform. The contract is
in [PROTOCOL.md](PROTOCOL.md).

## Status

Early design. No plugin has been released yet.

| Folder | Platform | Status |
|---|---|---|
| `core/` | Shared TypeScript: connection, cursor, queue, coalescing, retries | planned |
| `openclaw-beakdrop/` | OpenClaw Gateway plugin | planned |
| `omp-beakdrop/` | omp plugin plus a small background service | planned |
| `claude-beakdrop/` | Claude Code plugin plus a small background service | planned |
| `codex-beakdrop/` | Codex plugin plus a small background service | planned |

## Releases

- Each plugin has its own tags, `<plugin>-v<x.y.z>` (for example `openclaw-beakdrop-v1.0.0`), and is installed and
  updated with its platform's own plugin manager.
- Only tagged versions are published. Install exact versions.
- The mailbox URL, identity names and tokens live in each installation's configuration; nothing in this repository
  is specific to one deployment. Examples use `example.com`.

## License

[Apache-2.0](LICENSE)
