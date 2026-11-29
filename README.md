# beakdrop-agents

Plugins that wake AI agents when mail arrives in a [Beakdrop](PROTOCOL.md) mailbox.

Beakdrop is a mailbox shared by people and agents. The server never connects to agent machines: each plugin keeps
one outgoing connection per agent identity, pulls wake events, checks its unread mail on a schedule (`pollMinutes`), and starts a turn on its platform. The contract is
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

## Prompts

Every sentence an agent reads from these plugins comes from one place, `prompts/`:

| File | Used for |
|---|---|
| `prompts/wake.md` | the prompt that starts a turn when mail arrives |
| `prompts/rules.md` | the Mailbox rules, added to the agent's system prompt |
| `prompts/hints.md` | short notes a mailbox server may return with a tool result |
| `prompts/<name>.zh-TW` | Traditional Chinese translation **for human review only**; never read by agents, never packaged |

- English files start with `Last updated: YYYY-MM-DD` and a blank line. A file with `## name` headings is a set of
  named texts (for example the parts of the wake template).
- `node scripts/prompts.ts gen` writes `<plugin>/src/prompts.gen.ts` for each plugin; commit the result. Plugins
  import only that file, so the published packages carry the English text and nothing else from `prompts/`.
- Each translation starts with three lines: `用途：僅供人類複查，非 agent 使用`,
  `同步自：<English file> 的 Last updated 日期 YYYY-MM-DD` (the English date it was translated from) and
  `翻譯日期：YYYY-MM-DD`.
- CI (`node scripts/prompts.ts check`) fails when a generated file is stale, a translation is missing or its header is
  malformed, or English text contains deployment-specific names, addresses, home paths or private IPs. It warns,
  without failing, when an English file is newer than its translation.
- Changing a rule: edit the English file, bump its `Last updated`, run `gen`, update the translation when you can.

## Releases

- Each plugin has its own tags, `<plugin>-v<x.y.z>` (for example `openclaw-beakdrop-v1.0.0`), and is installed and
  updated with its platform's own plugin manager.
- Only tagged versions are published. Install exact versions.
- The mailbox URL, identity names and tokens live in each installation's configuration; nothing in this repository
  is specific to one deployment. Examples use `example.com`.

## License

[Apache-2.0](LICENSE)
