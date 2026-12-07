// A 找誰.md that passes checkDirectory against FIXTURE_MAILBOXES; for tests.
import type { Mailbox } from "./directory.ts";

export const FIXTURE_MAILBOXES: Mailbox[] = [
	{ name: "ada", address: "ada@agent.esapp.net", kind: "agent" },
	{ name: "mics", address: "mics@user.esapp.net", kind: "person" },
	{ name: "team", address: "team@group.esapp.net", kind: "group" },
];

export const DIRECTORY_MD = `# 找誰

## 部門與地址

| 業務 | 部門 | msg 地址 |
|---|---|---|
| 測試 | ada | \`ada@agent.esapp.net\` |

## 人物

| 稱呼 | 真名 | 角色 | 作息與回覆習性 |
|---|---|---|---|
| Ann | Ann Lee（測試） | 店員 | 平日 09:00–18:00 |
| Bob | Bob Wu | 會計 |  |

## LINE 群

### Shop
- 頻道：line-personal 群組 \`c1\`
<!-- members:c1 -->
- Ann
<!-- /members:c1 -->

### Ops
- 頻道：line-personal 群組 \`c2\`
<!-- members:c2 -->
- Bob（x）
<!-- /members:c2 -->

## 找人

<!-- who:auto -->
- Ann：Shop
<!-- /who:auto -->

## 自動檢查

<!-- check:auto -->
- 問題：無
<!-- /check:auto -->
`;
