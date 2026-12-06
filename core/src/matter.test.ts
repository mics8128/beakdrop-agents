import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseDirectory, waitFacts } from "./matter.ts";

const md = "## 人物\n| 稱呼 | 真名 |\n|---|---|\n| Ann | Ann Lee |\n| Bob | Bob Wu |\n\n## 群\n### Shop\n<!-- members:c1 -->\n- Ann\n<!-- /members:c1 -->\n### Ops\n<!-- members:c2 -->\n- Bob（x）\n<!-- /members:c2 -->\n";

test("parseDirectory reads people and group members", () => {
	const d = parseDirectory(md);
	assert.deepEqual([...d.people.keys()], ["Ann", "Bob"]);
	assert.deepEqual(d.groups.get("c2"), { name: "Ops", members: ["Bob"] });
});

test("waitFacts: unknown person, person outside the group, foreign session; matching waits give none; never throws", () => {
	const f = join(mkdtempSync(join(tmpdir(), "bd-")), "d.md");
	writeFileSync(f, md);
	const env = { url: "u", token: "t", directoryFile: f, agents: new Set(["dept-a"]), sessions: new Set(["agent:a:line:group:c1"]) };
	const facts = waitFacts(
		[
			{ who: "Zed", where: "note:x" },
			{ who: "bob", where: "session:agent:a:line:group:c1" },
			{ who: "Ann", where: "session:agent:a:line:group:c1" },
			{ who: "dept-a", where: "msg:abc" },
			{ who: "外部:Acme", where: "email:a@b.c" },
			{ who: "Ann", where: "session:agent:other:x" },
		],
		env,
	);
	assert.equal(facts.length, 3);
	assert.match(facts[0], /「Zed」不在找誰.md 人物表/);
	assert.match(facts[1], /Bob 不在「Shop」群.*他在：Ops/);
	assert.match(facts[2], /session:agent:other:x 不在本部門的對話清單/);
	assert.deepEqual(waitFacts([{ who: "Zed", where: "note:x" }], { ...env, directoryFile: "/nonexistent/d.md" }).map((x) => x.slice(0, 9)), ["找誰.md 讀不到"]);
	assert.deepEqual(waitFacts(undefined, env), []);
});
