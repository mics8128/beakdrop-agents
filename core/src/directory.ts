// The 找誰.md directory: parse, check (facts with line numbers), the last copy that passed, and the names a wait
// may use. Text returned here states facts; it never tells the model what to do.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Person {
	real: string;
	hours: string;
}

export interface Directory {
	/** Name (稱呼) → real name and hours, from the people table. */
	people: Map<string, Person>;
	/** Group id → heading and member names, from the members blocks. */
	groups: Map<string, { name: string; members: string[] }>;
}

/** An internal mailbox on the msg server (GET /api/directory). */
export interface Mailbox {
	name: string;
	address: string;
	kind: string;
}

/** Text before a "（" note: "Bob（x）" → "Bob". */
const bare = (s: string) => s.split("（")[0].trim();
const len = (s: string) => [...s].length;

/** Markdown with a "## 人物" table (name | real name | role | hours) and `<!-- members:<group id> -->` blocks of "- name" lines. */
export function parseDirectory(text: string): Directory {
	const people = new Map<string, Person>();
	const groups = new Map<string, { name: string; members: string[] }>();
	let section = "";
	let heading = "";
	let block: { name: string; members: string[] } | undefined;
	for (const l of text.split("\n")) {
		if (l.startsWith("## ")) section = l.slice(3).trim();
		else if (l.startsWith("### ")) heading = l.slice(4).trim();
		const open = /^<!-- members:(\w+) -->/.exec(l);
		if (open) groups.set(open[1], (block = { name: heading, members: [] }));
		else if (l.startsWith("<!-- /members:")) block = undefined;
		else if (block && l.startsWith("- ")) block.members.push(bare(l.slice(2)));
		else if (section === "人物" && l.startsWith("|")) {
			const [who, real, , hours] = l.split("|").slice(1).map((c) => c.trim());
			if (who && who !== "稱呼" && !/^:?-+:?$/.test(who)) people.set(who, { real: real ?? "", hours: hours ?? "" });
		}
	}
	return { people, groups };
}

// ---- check ----

export const REQUIRED_SECTIONS = ["部門與地址", "人物", "LINE 群", "找人", "自動檢查"];
export const PEOPLE_HEADER = ["稱呼", "真名", "角色", "作息與回覆習性"];
/** Characters per table cell, by "section|column"; other cells: LINE_LIMIT. */
export const CELL_LIMITS: Record<string, number> = {
	"|項目": 20,
	"|說明": 160,
	"部門與地址|業務": 90,
	"部門與地址|部門": 12,
	"部門與地址|msg 地址": 40,
	"人物|稱呼": 12,
	"人物|真名": 20,
	"人物|角色": 60,
	"人物|作息與回覆習性": 80,
	"Telegram 群|topic": 10,
	"Telegram 群|名稱": 20,
	"Telegram 群|用途": 30,
};
/** Characters per "- 頻道：…" style line in the LINE 群 section, by label. */
export const LINE_ITEM_LIMITS: Record<string, number> = { 頻道: 100, 用途: 80, 注意: 100, 舊名: 40 };
export const WHERE_LIMIT = 150; // each "去哪找" bullet
export const LINE_LIMIT = 160; // any other line or cell
export const FILE_LIMIT = 10_000;
export const PEOPLE_LIMIT = 40;

const MARKER = /^<!-- (\/?)(members:\w+|who:auto|check:auto) -->\s*$/;

/** Problems of a directory text, one fact each ("第 N 行：…"); mailboxes unset: the mailbox checks are skipped. */
export function checkDirectory(text: string, mailboxes?: readonly Mailbox[]): string[] {
	if (!text.trim()) return ["找誰.md 是空的"];
	const out: string[] = [];
	const at = (n: number, m: string) => out.push(`第 ${n} 行：${m}`);
	const dir = parseDirectory(text);
	const known = new Set([...dir.people].flatMap(([k, p]) => [k, bare(p.real)]).filter(Boolean).map((s) => s.toLowerCase()));
	const kindOf = new Map(mailboxes?.map((m) => [m.name.toLowerCase(), m.kind]));
	const sections = new Set<string>();
	const seenMarkers = new Set<string>();
	const seenPeople = new Set<string>();
	let section = "";
	let channel = ""; // the "- 頻道：" line of the current ### heading
	let header: string[] | undefined;
	let open: { name: string; line: number } | undefined;
	text.split("\n").forEach((l, i) => {
		const n = i + 1;
		if (/\bu[0-9a-f]{32}\b/.test(l)) at(n, "有 LINE mid（u 加 32 碼）");
		if (l.startsWith("## ")) {
			section = l.slice(3).trim();
			sections.add(section);
			header = undefined;
			channel = "";
			return;
		}
		if (l.startsWith("### ")) {
			channel = "";
			return;
		}
		if (l.startsWith("# ")) return;
		const mk = MARKER.exec(l);
		if (mk) {
			const [, close, name] = mk;
			if (close) {
				if (open?.name === name) open = undefined;
				else at(n, `<!-- /${name} --> 沒有對應的開頭標記`);
				return;
			}
			if (open) at(open.line, `<!-- ${open.name} --> 沒有結尾標記`);
			if (seenMarkers.has(name)) at(n, `<!-- ${name} --> 出現第二次`);
			seenMarkers.add(name);
			open = { name, line: n };
			const id = name.startsWith("members:") ? name.slice(8) : "";
			if (id && !channel.includes(id)) at(n, `成員區塊 ${id} 所在的群，「頻道：」行沒有這個 id`);
			return;
		}
		if (open?.name.startsWith("members:") && l.startsWith("- ")) {
			const who = bare(l.slice(2));
			if (!known.has(who.toLowerCase())) at(n, `成員「${who}」不在人物表`);
		}
		if (open?.name === "check:auto" && l.startsWith("- 問題：") && l.trim() !== "- 問題：無") at(n, `自動檢查：${l.slice(2).trim()}`);
		if (l.startsWith("|")) {
			const cells = l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
			if (!header) {
				header = cells;
				if (section === "人物" && cells.join("|") !== PEOPLE_HEADER.join("|")) at(n, `人物表表頭是「${cells.join(" | ")}」，應有欄位：${PEOPLE_HEADER.join(" | ")}`);
				return;
			}
			if (cells.every((c) => /^:?-+:?$/.test(c))) return;
			if (cells.length !== header.length) at(n, `${cells.length} 欄，表頭 ${header.length} 欄`);
			cells.forEach((c, j) => {
				const limit = CELL_LIMITS[`${section}|${header![j]}`] ?? LINE_LIMIT;
				if (len(c) > limit) at(n, `「${cells[0]}」的${header![j] ?? `第 ${j + 1} 欄`} ${len(c)} 字，上限 ${limit}`);
			});
			if (section === "人物") {
				const who = cells[0] ?? "";
				if (!who) at(n, "稱呼是空的");
				else if (seenPeople.has(who.toLowerCase())) at(n, `稱呼「${who}」重複`);
				else if (kindOf.get(who.toLowerCase()) === "agent" || kindOf.get(who.toLowerCase()) === "group") at(n, `稱呼「${who}」和內部信箱同名（${kindOf.get(who.toLowerCase())}）`);
				seenPeople.add(who.toLowerCase());
			}
			if (section === "部門與地址" && mailboxes) {
				const addr = /([A-Za-z0-9._-]+)@agent\.esapp\.net/.exec(cells[2] ?? "")?.[1];
				if (!addr || kindOf.get(addr.toLowerCase()) !== "agent") at(n, `「${cells[1]}」的地址 ${cells[2] ?? ""} 不是內部 agent 信箱`);
			}
			return;
		}
		header = undefined;
		if (!l.trim()) return;
		const item = section === "LINE 群" ? /^- ([^：]+)：/.exec(l)?.[1] : undefined;
		if (item === "頻道") channel = l;
		const limit = item && LINE_ITEM_LIMITS[item] ? LINE_ITEM_LIMITS[item] : section === "去哪找" && l.startsWith("- ") ? WHERE_LIMIT : LINE_LIMIT;
		if (len(l) > limit) at(n, `${len(l)} 字，上限 ${limit}`);
	});
	if (open) at(open.line, `<!-- ${open.name} --> 沒有結尾標記`);
	for (const s of REQUIRED_SECTIONS) if (!sections.has(s)) out.push(`缺少段落「## ${s}」`);
	if (dir.people.size > PEOPLE_LIMIT) out.push(`人物表 ${dir.people.size} 列，上限 ${PEOPLE_LIMIT}`);
	if (len(text) > FILE_LIMIT) out.push(`全檔 ${len(text)} 字，上限 ${FILE_LIMIT}`);
	return out;
}

// ---- load: the current file, else the last copy that passed ----

export interface DirectoryEnv {
	url: string;
	token: string;
	directoryFile?: string;
	/** Where the last copy that passed is kept; unset: no copy. */
	directoryCache?: string;
}

export interface Loaded {
	/** The directory in use: the current file when it passed, else the last copy that passed. */
	dir?: Directory;
	source: "file" | "cache" | "none";
	/** Unix ms the copy in use was saved (cache) or read (file). */
	at?: number;
	/** Problems of the current file. */
	problems: string[];
	/** Internal mailboxes; unset: the server could not be read. */
	mailboxes?: Mailbox[];
}

const MAILBOX_TTL = 10 * 60_000;
const mailboxCache = new Map<string, { at: number; list: Mailbox[] }>();

/** Internal mailboxes (agents, people, groups), kept 10 minutes; undefined when the server cannot be read. */
export async function mailboxes(env: Pick<DirectoryEnv, "url" | "token">, now = Date.now()): Promise<Mailbox[] | undefined> {
	const hit = mailboxCache.get(env.url);
	if (hit && now - hit.at < MAILBOX_TTL) return hit.list;
	try {
		const res = await fetch(`${env.url.replace(/\/+$/, "")}/api/directory`, { headers: { Authorization: `Bearer ${env.token}` } });
		if (!res.ok) return undefined;
		const list = (((await res.json()) as { entries?: Mailbox[] }).entries ?? []).map(({ name, address, kind }) => ({ name, address, kind }));
		mailboxCache.set(env.url, { at: now, list });
		return list;
	} catch {
		return undefined;
	}
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function readCache(file: string | undefined): { savedAt: number; sha256: string; text: string } | undefined {
	if (!file) return undefined;
	try {
		const c = JSON.parse(readFileSync(file, "utf8"));
		return typeof c?.text === "string" && typeof c.savedAt === "number" ? c : undefined;
	} catch {
		return undefined;
	}
}

/** Reads and checks the directory file; a file that passes replaces the cached copy, one that fails falls back to it. */
export async function loadDirectory(env: DirectoryEnv, now = Date.now()): Promise<Loaded> {
	const boxes = await mailboxes(env, now);
	let text: string | undefined;
	let problems: string[];
	try {
		text = readFileSync(env.directoryFile ?? "", "utf8");
		problems = checkDirectory(text, boxes);
	} catch (e) {
		problems = [`找誰.md 讀不到（${env.directoryFile}）：${(e as Error).message}`];
	}
	const cached = readCache(env.directoryCache);
	if (text !== undefined && problems.length === 0) {
		const h = sha(text);
		if (env.directoryCache && cached?.sha256 !== h) {
			mkdirSync(dirname(env.directoryCache), { recursive: true });
			const tmp = `${env.directoryCache}.tmp`;
			writeFileSync(tmp, JSON.stringify({ savedAt: now, sha256: h, text }), { mode: 0o600 });
			renameSync(tmp, env.directoryCache);
		}
		return { dir: parseDirectory(text), source: "file", at: now, problems, mailboxes: boxes };
	}
	if (cached) return { dir: parseDirectory(cached.text), source: "cache", at: cached.savedAt, problems, mailboxes: boxes };
	return { source: "none", problems, mailboxes: boxes };
}

// ---- names a wait may use ----

export const OTHER = /^其他[:：]/;

/** Wait names not in the list (people names, real names, internal mailbox names or addresses); undefined when the list is incomplete. */
export function unknownWaiters(waits: unknown, l: Loaded): string[] | undefined {
	if (!Array.isArray(waits) || waits.length === 0) return [];
	if (!l.dir || !l.mailboxes) return undefined;
	const names = new Set(
		[...[...l.dir.people].flatMap(([k, p]) => [k, bare(p.real)]), ...l.mailboxes.flatMap((m) => [m.name, m.address])].filter(Boolean).map((s) => s.toLowerCase()),
	);
	const out: string[] = [];
	for (const w of waits) {
		const raw = w && typeof w === "object" && "who" in w ? w.who : undefined;
		const who = typeof raw === "string" ? raw.trim() : "";
		if (who && !OTHER.test(who) && !names.has(who.toLowerCase()) && !out.includes(who)) out.push(who);
	}
	return out;
}

const KIND: Record<string, string> = { agent: "agent", person: "人員", group: "群組" };
export const fmtTime = (ms: number) => new Date(ms).toLocaleString("sv-SE", { timeZone: "Asia/Taipei" }).slice(5, 16);

/** One line naming the list: people and mailboxes. */
export function namesLine(l: Loaded): string {
	const people = l.dir ? [...l.dir.people.keys()].join("、") : "（無）";
	const boxes = l.mailboxes ? l.mailboxes.map((m) => m.name).join("、") : "（讀不到）";
	return `人物：${people}；內部信箱：${boxes}`;
}

/** Where the list comes from, as one line. */
export function sourceLine(l: Loaded): string {
	if (l.source === "file") return "來源：找誰.md（檢查通過）";
	const why = `目前的找誰.md 檢查未通過：${l.problems[0] ?? ""}${l.problems.length > 1 ? ` 等 ${l.problems.length} 項` : ""}`;
	if (l.source === "cache") return `來源：上一份通過檢查的資料（${fmtTime(l.at!)} 存）；${why}`;
	return `來源：無可用資料；${why}`;
}

/** The who_directory tool: the list, or the check of the current file. */
export async function runWhoTool(p: Record<string, unknown>, env: DirectoryEnv): Promise<string> {
	if (!env.directoryFile) return "這個部門沒有設定找誰.md（directoryFile）";
	const l = await loadDirectory(env);
	if (p.action === "check") {
		const tail = l.mailboxes ? "" : "\n內部信箱讀不到：部門地址與撞名沒有核對";
		if (l.problems.length === 0) return `找誰.md 檢查通過：${l.dir!.people.size} 人、${l.dir!.groups.size} 個群、${l.mailboxes?.length ?? 0} 個內部信箱${tail}`;
		return `找誰.md 檢查未通過（${l.problems.length} 項）：\n${l.problems.join("\n")}${tail}`;
	}
	if (p.action !== "list") throw new Error("action must be list or check");
	const lines = [sourceLine(l)];
	const name = typeof p.name === "string" ? p.name.trim().toLowerCase() : "";
	const person = l.dir && [...l.dir.people].find(([k, v]) => k.toLowerCase() === name || bare(v.real).toLowerCase() === name);
	const box = l.mailboxes?.find((m) => m.name.toLowerCase() === name || m.address.toLowerCase() === name);
	if (name && (person || box)) {
		if (person) {
			const [k, v] = person;
			const groups = [...l.dir!.groups.values()].filter((g) => g.members.includes(k) || g.members.includes(bare(v.real))).map((g) => g.name);
			lines.push(`人物：${k}｜${v.real}｜${v.hours || "（作息未填）"}`, `LINE 群：${groups.join("、") || "（不在任何群）"}`);
		}
		if (box) lines.push(`內部信箱：${box.address}（${KIND[box.kind] ?? box.kind}）`);
		return lines.join("\n");
	}
	if (name) lines.push(`「${p.name}」不在名單`);
	if (l.dir) {
		lines.push("人物（稱呼｜真名｜作息與回覆習性）：", ...[...l.dir.people].map(([k, v]) => `- ${k}｜${v.real}｜${v.hours}`));
		lines.push("LINE 群成員：", ...[...l.dir.groups.values()].map((g) => `- ${g.name}：${g.members.join("、")}`));
	}
	lines.push(l.mailboxes ? `內部信箱：${l.mailboxes.map((m) => `${m.name}（${KIND[m.kind] ?? m.kind}）`).join("、")}` : "內部信箱：讀不到");
	lines.push("其他: 開頭的等待不核對名單");
	return lines.join("\n");
}

// ---- watch: wake the directory's owner while the file fails ----

export const WATCH_TITLE = "[找誰檢查] 找誰.md 檢查未通過";

interface WatchState {
	pending?: string;
	reported?: string;
	matter?: string;
}

async function api(env: DirectoryEnv, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
	const res = await fetch(`${env.url.replace(/\/+$/, "")}${path}`, {
		method,
		headers: { Authorization: `Bearer ${env.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : `HTTP ${res.status}`);
	return json;
}

/**
 * One watch step (every 60 s on the owner's plugin): the same problems twice in a row open a matter due now (the server
 * wakes its owner), changed problems move its due to now once more, a file that passes closes it. Returns what it did.
 */
export async function watchDirectory(env: DirectoryEnv, stateFile: string, now = Date.now()): Promise<string | undefined> {
	const l = await loadDirectory(env, now);
	if (!l.mailboxes) return undefined; // server unreadable: neither the check nor the matter is complete
	let st: WatchState = {};
	try {
		st = JSON.parse(readFileSync(stateFile, "utf8"));
	} catch {}
	const save = () => {
		mkdirSync(dirname(stateFile), { recursive: true });
		writeFileSync(`${stateFile}.tmp`, JSON.stringify(st));
		renameSync(`${stateFile}.tmp`, stateFile);
	};
	if (l.problems.length === 0) {
		if (!st.pending && !st.matter) return undefined;
		const closed = st.matter;
		if (closed) await api(env, "POST", `/api/matters/${closed}/close`, { result: "done", evidence: `找誰.md ${fmtTime(now)} 檢查通過` }).catch(() => {});
		st = {};
		save();
		return closed ? `closed ${closed}` : undefined;
	}
	const h = sha(l.problems.join("\n"));
	if (st.pending !== h) {
		st.pending = h;
		save();
		return undefined;
	}
	if (st.reported === h) return undefined;
	const detail = l.problems.join("\n").slice(0, 1500);
	const due = String(Math.floor(now / 1000));
	if (!st.matter) {
		const open = (await api(env, "GET", `/api/matters?${new URLSearchParams({ q: WATCH_TITLE })}`)).matters as Array<{ id: string; title: string }> | undefined;
		st.matter = open?.find((m) => m.title === WATCH_TITLE)?.id;
	}
	if (st.matter) {
		try {
			await api(env, "PATCH", `/api/matters/${st.matter}`, { due, detail, note: "檢查結果變了" });
		} catch {
			st.matter = undefined; // closed or gone: open a new one
		}
	}
	if (!st.matter) {
		const r = await api(env, "POST", "/api/matters", { title: WATCH_TITLE, due, next: "找誰.md 檢查通過", detail });
		st.matter = (r.matter as { id?: string } | undefined)?.id ?? /^T[0-9]+/.exec(String(r.text))?.[0];
	}
	st.reported = h;
	save();
	return `reported ${st.matter}`;
}
