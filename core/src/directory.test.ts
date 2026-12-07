import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DIRECTORY_MD, FIXTURE_MAILBOXES } from "./directory.fixture.ts";
import { WATCH_TITLE, checkDirectory, loadDirectory, parseDirectory, runWhoTool, watchDirectory } from "./directory.ts";
import { runMatterTool } from "./matter.ts";

/** A mailbox server: /api/directory lists FIXTURE_MAILBOXES, matters are created as T2001. */
async function fakeServer() {
	const seen: Array<{ method: string; url: string; body: any }> = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			seen.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : undefined });
			const json =
				req.url === "/api/directory" ? { entries: FIXTURE_MAILBOXES } : req.url!.startsWith("/api/matters?") ? { matters: [], text: "" } : { matter: { id: "T2001" }, text: "T2001｜SERVER" };
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(json));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { seen, url, close: () => (server.closeAllConnections(), server.close()) };
}

function files() {
	const d = mkdtempSync(join(tmpdir(), "bd-dir-"));
	const directoryFile = join(d, "找誰.md");
	writeFileSync(directoryFile, DIRECTORY_MD);
	return { directoryFile, directoryCache: join(d, "state", "directory-good.json"), state: join(d, "state", "directory-watch.json") };
}

test("parseDirectory reads people (real name, hours) and group members", () => {
	const d = parseDirectory(DIRECTORY_MD);
	assert.deepEqual([...d.people.keys()], ["Ann", "Bob"]);
	assert.deepEqual(d.people.get("Ann"), { real: "Ann Lee（測試）", hours: "平日 09:00–18:00" });
	assert.deepEqual(d.groups.get("c2"), { name: "Ops", members: ["Bob"] });
});

test("checkDirectory: the fixture passes; each broken rule is one fact with its line", () => {
	assert.deepEqual(checkDirectory(DIRECTORY_MD, FIXTURE_MAILBOXES), []);
	const cases: Array<[string, string, RegExp]> = [
		["| 店員 |", `| ${"長".repeat(61)} |`, /^第 13 行：「Ann」的角色 61 字，上限 60$/],
		["- Ann\n<!-- /members:c1 -->", "- Ann\n- Zed\n<!-- /members:c1 -->", /成員「Zed」不在人物表/],
		["<!-- /members:c2 -->\n", "", /<!-- members:c2 --> 沒有結尾標記/],
		["- 問題：無", "- 問題：群名不一致：Shop", /自動檢查：問題：群名不一致：Shop/],
		["| 會計 |", "| 會計 u0123456789abcdef0123456789abcdef |", /有 LINE mid/],
		["`ada@agent.esapp.net`", "`zed@agent.esapp.net`", /「ada」的地址 `zed@agent.esapp.net` 不是內部 agent 信箱/],
		["| Bob | Bob Wu |", "| ann | Bob Wu |", /稱呼「ann」重複/],
		["| Bob | Bob Wu |", "| ada | Bob Wu |", /稱呼「ada」和內部信箱同名（agent）/],
		["| 稱呼 | 真名 | 角色 | 作息與回覆習性 |", "| 稱呼 | 真名 | 角色 |", /人物表表頭是「稱呼 \| 真名 \| 角色」/],
		["## 找人", "## 找找", /缺少段落「## 找人」/],
		["群組 `c2`", "群組 `c9`", /成員區塊 c2 所在的群，「頻道：」行沒有這個 id/],
		["| 會計 |  |", "| 會計 |", /2 欄|3 欄，表頭 4 欄/],
	];
	for (const [from, to, want] of cases) {
		assert.ok(DIRECTORY_MD.includes(from), from);
		const got = checkDirectory(DIRECTORY_MD.replace(from, to), FIXTURE_MAILBOXES);
		assert.ok(got.some((p) => want.test(p)), `${want}: ${JSON.stringify(got)}`);
	}
	assert.deepEqual(checkDirectory("  \n"), ["找誰.md 是空的"]);
	assert.match(checkDirectory(DIRECTORY_MD + "x".repeat(10_000)).join("\n"), /全檔 \d+ 字，上限 10000/);
});

test("loadDirectory keeps the last copy that passed and uses it while the file fails", async () => {
	const srv = await fakeServer();
	try {
		const f = files();
		const env = { url: srv.url, token: "t", ...f };
		const good = await loadDirectory(env, Date.UTC(2026, 11, 7, 0, 0));
		assert.equal(good.source, "file");
		assert.equal(JSON.parse(readFileSync(f.directoryCache, "utf8")).text, DIRECTORY_MD);
		writeFileSync(f.directoryFile, DIRECTORY_MD.replace("## 人物", "## 人"));
		const bad = await loadDirectory(env);
		assert.equal(bad.source, "cache");
		assert.deepEqual([...bad.dir!.people.keys()], ["Ann", "Bob"]);
		assert.match(bad.problems.join("\n"), /缺少段落「## 人物」/);
		assert.equal(JSON.parse(readFileSync(f.directoryCache, "utf8")).text, DIRECTORY_MD, "a failing file never replaces the copy");
		const list = await runWhoTool({ action: "list" }, env);
		assert.match(list, /^來源：上一份通過檢查的資料（12-07 08:00 存）；目前的找誰.md 檢查未通過：第 21 行：成員「Ann」不在人物表 等 3 項\n/);
		rmSync(f.directoryCache);
		assert.equal((await loadDirectory(env)).source, "none");
	} finally {
		srv.close();
	}
});

test("who_directory: list, one name, check", async () => {
	const srv = await fakeServer();
	try {
		const env = { url: srv.url, token: "t", ...files() };
		const list = await runWhoTool({ action: "list" }, env);
		assert.match(list, /^來源：找誰.md（檢查通過）\n人物（稱呼｜真名｜作息與回覆習性）：\n- Ann｜Ann Lee（測試）｜平日 09:00–18:00\n- Bob｜Bob Wu｜\n/);
		assert.match(list, /內部信箱：ada（agent）、mics（人員）、team（群組）\n其他: 開頭的等待不核對名單$/);
		assert.equal(await runWhoTool({ action: "list", name: "ann lee" }, env), "來源：找誰.md（檢查通過）\n人物：Ann｜Ann Lee（測試）｜平日 09:00–18:00\nLINE 群：Shop");
		assert.match(await runWhoTool({ action: "list", name: "Zed" }, env), /「Zed」不在名單\n人物/);
		assert.equal(await runWhoTool({ action: "check" }, env), "找誰.md 檢查通過：2 人、2 個群、3 個內部信箱");
		writeFileSync(env.directoryFile, DIRECTORY_MD.replace("- Ann\n<!--", "- Zed\n<!--"));
		assert.equal(await runWhoTool({ action: "check" }, env), "找誰.md 檢查未通過（1 項）：\n第 21 行：成員「Zed」不在人物表");
	} finally {
		srv.close();
	}
});

test("matter waits outside the who list are refused before the server is called; 其他: and mailboxes pass", async () => {
	const srv = await fakeServer();
	try {
		const env = { url: srv.url, token: "t", ...files() };
		await assert.rejects(runMatterTool("matter_add", { title: "x", waits: [{ who: "Zed", where: "note:x" }, { who: "外部:Acme", where: "note:y" }] }, env), (e: Error) => {
			assert.match(e.message, /^等待的人「Zed」、「外部:Acme」不在名單。人物：Ann、Bob；內部信箱：ada、mics、team；其他: 開頭不核對名單$/);
			return true;
		});
		await assert.rejects(runMatterTool("matter_update", { id: "T2001", waits: [{ who: "Zed", where: "note:x" }] }, env));
		assert.ok(!srv.seen.some((x) => x.url.startsWith("/api/matters")), "nothing reached the server");
		const ok = [{ who: "其他:Acme", where: "email:a@b.c" }, { who: "ann lee", where: "note:x" }, { who: "ADA@agent.esapp.net", where: "msg:t" }, { who: "Mics", where: "telegram:1" }];
		assert.equal(await runMatterTool("matter_add", { title: "x", waits: ok }, env), "T2001｜SERVER");
		// no list at all: not refused, the fact says so
		writeFileSync(env.directoryFile, "");
		rmSync(env.directoryCache);
		assert.match(await runMatterTool("matter_add", { title: "x", waits: [{ who: "Zed", where: "note:x" }] }, env), /^T2001｜SERVER\n名單無法取得，等待沒有核對/);
		// no directoryFile configured: waits are not checked
		assert.equal(await runMatterTool("matter_add", { title: "x", waits: [{ who: "Zed", where: "note:x" }] }, { url: srv.url, token: "t" }), "T2001｜SERVER");
	} finally {
		srv.close();
	}
});

test("watchDirectory: same problems twice open one matter due now, changes move its due once, passing closes it", async () => {
	const srv = await fakeServer();
	try {
		const f = files();
		const env = { url: srv.url, token: "tok-ollie", ...f };
		const now = Date.UTC(2026, 11, 7, 4, 0);
		const calls = () => srv.seen.filter((x) => x.url.startsWith("/api/matters")).map((x) => `${x.method} ${x.url.split("?")[0]}`);
		assert.equal(await watchDirectory(env, f.state, now), undefined, "passing with nothing open: no state");
		assert.ok(!existsSync(f.state));
		writeFileSync(f.directoryFile, DIRECTORY_MD.replace("- Ann\n<!--", "- Zed\n<!--"));
		assert.equal(await watchDirectory(env, f.state, now), undefined, "first sighting waits for a second");
		assert.equal(await watchDirectory(env, f.state, now + 60_000), "reported T2001");
		const add = srv.seen.find((x) => x.method === "POST" && x.url === "/api/matters")!;
		assert.deepEqual(add.body, { title: WATCH_TITLE, due: String((now + 60_000) / 1000), next: "找誰.md 檢查通過", detail: "第 21 行：成員「Zed」不在人物表" });
		assert.equal(await watchDirectory(env, f.state, now + 120_000), undefined, "same problems: no second wake");
		writeFileSync(f.directoryFile, DIRECTORY_MD.replace("- Ann\n<!--", "- Yan\n<!--"));
		await watchDirectory(env, f.state, now + 180_000);
		assert.equal(await watchDirectory(env, f.state, now + 240_000), "reported T2001");
		const patch = srv.seen.find((x) => x.method === "PATCH")!;
		assert.deepEqual(patch.body, { due: String((now + 240_000) / 1000), detail: "第 21 行：成員「Yan」不在人物表", note: "檢查結果變了" });
		writeFileSync(f.directoryFile, DIRECTORY_MD);
		assert.equal(await watchDirectory(env, f.state, now + 300_000), "closed T2001");
		assert.deepEqual(srv.seen.at(-1)!.body, { result: "done", evidence: "找誰.md 12-07 12:05 檢查通過" });
		assert.deepEqual(calls(), ["GET /api/matters", "POST /api/matters", "PATCH /api/matters/T2001", "POST /api/matters/T2001/close"]);
		assert.equal(await watchDirectory(env, f.state, now + 360_000), undefined);
	} finally {
		srv.close();
	}
});
