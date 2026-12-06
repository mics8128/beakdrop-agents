// Matter (事) tools shared by the plugins: the six tool definitions, the REST calls and the facts appended to a
// response. The server's `text` is returned as is; this module only adds facts and never blocks a call.
import { existsSync, readFileSync } from "node:fs";

export const MATTER_ID = /^T[0-9]{1,9}$/;

/** What a plugin knows about the caller; `fetch` is replaceable for tests. */
export interface MatterEnv {
	url: string;
	token: string;
	/** Conversation the call comes from (recorded as the matter's origin), and the run id. */
	origin?: string;
	originRun?: string;
	/** Mailbox identity names on this machine: known waiters besides the people table. */
	agents?: ReadonlySet<string>;
	/** People and group directory (markdown, see parseDirectory); unset: no directory facts. */
	directoryFile?: string;
	/** Session keys the caller's department has; unset: no session facts. */
	sessions?: ReadonlySet<string>;
}

interface Param {
	type: string;
	description: string;
	items?: unknown;
	properties?: Record<string, unknown>;
	enum?: string[];
}
const s = (description: string): Param => ({ type: "string", description });
const strings = (description: string): Param => ({ type: "array", description, items: { type: "string" } });
const id = s("Matter number, e.g. T2013");
const wait = {
	type: "object",
	additionalProperties: false,
	required: ["who", "where"],
	properties: {
		who: s("Who the matter waits on: a name, a mailbox identity, or 外部:<name>"),
		where: s("Where: session:<key>, msg:<thread id>, voice:<device>, email:<address>, note:<text>, or any non-empty string"),
		verify: s("How the answer is verified (optional)"),
	},
};
const waits = { type: "array", description: "Whom the matter waits on; on update the list replaces the old one (an entry with id keeps its asks)", items: wait };
const ask = (what: string) => ({
	type: "object",
	additionalProperties: false,
	required: ["wait", "text"],
	properties: { wait: s("Wait id or who@where"), text: s(what) },
});

export interface MatterTool {
	name: string;
	description: string;
	parameters: { type: "object"; additionalProperties: false; required?: string[]; properties: Record<string, unknown> };
}

const obj = (properties: Record<string, unknown>, required?: string[]) => ({ type: "object" as const, additionalProperties: false as const, ...(required ? { required } : {}), properties });

// Descriptions state what a field is; they never tell the model what to do.
export const MATTER_TOOLS: MatterTool[] = [
	{
		name: "matter_add",
		description: "Creates a matter (事) on the mailbox server; returns its card. The calling conversation and run are recorded as its origin.",
		parameters: obj(
			{
				title: s("Matter title"),
				due: s("Due time, 'YYYY-MM-DD HH:MM' (Asia/Taipei) or unix seconds"),
				next: s("The next step"),
				owner: s("Mailbox identity of the owner; default: the caller"),
				requester: s("Mailbox identity that asked for it"),
				detail: s("Background text"),
				threads: strings("Thread ids the matter is attached to"),
				waits,
				note: s("First log entry"),
			},
			["title", "due", "next"],
		),
	},
	{
		name: "matter_list",
		description: "Lists matters, one line each. Default: not closed, owned or requested by the caller.",
		parameters: obj({
			scope: { ...s("mine: owned or requested by the caller; all: every matter"), enum: ["mine", "all"] },
			owner: s("Owner mailbox identity"),
			requester: s("Requester mailbox identity"),
			who: s("Matters waiting on this who"),
			where: s("Matters waiting at this where"),
			state: s("open, waiting, verifying, delivered, done, cancelled, or active (not closed; default)"),
			overdue: { type: "boolean", description: "Only matters past their due time" },
			thread: s("Matters attached to this thread id"),
			q: s("Search in title, old numbers and T numbers"),
			limit: { type: "number", description: "Maximum lines; default 100, at most 500" },
		}),
	},
	{
		name: "matter_get",
		description: "Returns the full card of a matter: fields, waits with asks and replies, threads, log.",
		parameters: obj({ id }, ["id"]),
	},
	{
		name: "matter_update",
		description: "Changes fields of a matter; only the owner or requester may. State delivered notifies the requester.",
		parameters: obj(
			{
				id,
				title: s("Matter title"),
				owner: s("Owner mailbox identity"),
				requester: s("Requester mailbox identity"),
				due: s("Due time, 'YYYY-MM-DD HH:MM' (Asia/Taipei) or unix seconds"),
				next: s("The next step"),
				detail: s("Background text"),
				state: { ...s("open, waiting, verifying or delivered"), enum: ["open", "waiting", "verifying", "delivered"] },
				threads_add: strings("Thread ids to attach"),
				threads_remove: strings("Thread ids to detach"),
				waits,
				ask: ask("Text asked"),
				answer: ask("Text of the reply"),
				note: s("A log entry"),
			},
			["id"],
		),
	},
	{
		name: "matter_note",
		description: "Adds a log entry to a matter; anyone may. A note from outside the owner's department notifies the owner.",
		parameters: obj({ id, text: s("Log entry") }, ["id", "text"]),
	},
	{
		name: "matter_close",
		description: "Closes a matter as done or cancelled; only the owner or requester may. A matter with an origin reports back to its creator.",
		parameters: obj({ id, result: { ...s("done or cancelled"), enum: ["done", "cancelled"] }, evidence: s("Evidence for done, or the reason for cancelled") }, ["id", "result", "evidence"]),
	},
];

/** One-line description of the tools for a plugin's prompt guidance. */
export const MATTER_GUIDANCE = "Matters (事, T numbers) are shared work items on the mailbox server: matter_add, matter_list, matter_get, matter_update, matter_note, matter_close.";

// ---- people and groups directory ----

export interface Directory {
	/** Name → real name, from the people table. */
	people: Map<string, string>;
	/** Group id → heading and member names, from the members blocks. */
	groups: Map<string, { name: string; members: string[] }>;
}

/** Markdown with a "## 人物" table (name | real name) and `<!-- members:<group id> -->` blocks of "- name" lines. */
export function parseDirectory(text: string): Directory {
	const people = new Map<string, string>();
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
		else if (block && l.startsWith("- ")) block.members.push(l.slice(2).split("（")[0].trim());
		else if (section === "人物" && l.startsWith("|")) {
			const [who, real] = l.split("|").slice(1).map((c) => c.trim());
			if (who && who !== "稱呼" && !/^:?-+:?$/.test(who)) people.set(who, real ?? "");
		}
	}
	return { people, groups };
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Facts about the waits of a call: names and places that do not match the directory or the department's sessions. */
export function waitFacts(waits: unknown, env: MatterEnv): string[] {
	if (!Array.isArray(waits)) return [];
	let dir: Directory | undefined;
	const out: string[] = [];
	if (env.directoryFile) {
		if (existsSync(env.directoryFile)) dir = parseDirectory(readFileSync(env.directoryFile, "utf8"));
		else out.push(`找誰.md 讀不到（${env.directoryFile}），人物表與群成員沒有核對`);
	}
	for (const w of waits) {
		const who = str((w as Record<string, unknown>)?.who);
		const where = str((w as Record<string, unknown>)?.where);
		let name: string | undefined;
		if (dir && who && !who.startsWith("外部")) {
			name = [...dir.people.keys()].find((k) => k.toLowerCase() === who.toLowerCase());
			if (!name && !env.agents?.has(who)) out.push(`「${who}」不在找誰.md 人物表，也不是本機的信箱名稱；人物表：${[...dir.people.keys()].join("、")}`);
		}
		const key = where.startsWith("session:") ? where.slice(8) : undefined;
		if (key && env.sessions && !env.sessions.has(key)) out.push(`${where} 不在本部門的對話清單`);
		const gid = name && key ? /:group:([0-9a-z]+)$/i.exec(key)?.[1] : undefined;
		const g = gid ? dir!.groups.get(gid) : undefined;
		const real = name ? dir!.people.get(name) : undefined;
		const has = (m: string[]) => m.includes(name!) || (!!real && m.includes(real));
		if (g && !has(g.members)) {
			const at = [...dir!.groups.values()].filter((x) => has(x.members)).map((x) => x.name);
			out.push(`${name} 不在「${g.name}」群（找誰.md 成員）；他在：${at.join("、") || "（名冊上沒有他在的群）"}`);
		}
	}
	return out;
}

// ---- REST ----

const ADD = ["title", "due", "next", "owner", "requester", "detail", "threads", "waits", "note"];
const UPDATE = ["title", "owner", "requester", "due", "next", "detail", "state", "threads_add", "threads_remove", "waits", "ask", "answer", "note"];
const LIST = ["scope", "owner", "requester", "who", "where", "state", "thread", "q", "limit"];
const pick = (p: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));

function matterId(v: unknown): string {
	const m = /^T?([0-9]{1,9})$/i.exec(str(v));
	if (!m) throw new Error(`'${str(v)}' is not a matter number (T2013)`);
	return `T${m[1]}`;
}

async function call(env: MatterEnv, method: string, path: string, body?: unknown): Promise<string> {
	const res = await fetch(`${env.url.replace(/\/+$/, "")}${path}`, {
		method,
		headers: { Authorization: `Bearer ${env.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const json = (await res.json().catch(() => ({}))) as { text?: unknown; error?: unknown };
	const text = typeof json.text === "string" ? json.text : typeof json.error === "string" ? json.error : `HTTP ${res.status}`;
	if (!res.ok) throw new Error(text);
	return text;
}

/** Runs a matter tool; returns the server's text with any facts appended. Throws only for what the server refuses. */
export async function runMatterTool(name: string, p: Record<string, unknown>, env: MatterEnv): Promise<string> {
	let text: string;
	let facts: string[] = [];
	switch (name) {
		case "matter_add":
			text = await call(env, "POST", "/api/matters", { ...pick(p, ADD), ...(env.origin ? { origin: env.origin } : {}), ...(env.originRun ? { origin_run: env.originRun } : {}) });
			facts = waitFacts(p.waits, env);
			break;
		case "matter_list": {
			const q = new URLSearchParams(Object.entries(pick(p, LIST)).map(([k, v]) => [k, String(v)]));
			if (p.overdue === true) q.set("overdue", "1");
			text = await call(env, "GET", `/api/matters?${q}`);
			break;
		}
		case "matter_get":
			text = await call(env, "GET", `/api/matters/${matterId(p.id)}`);
			break;
		case "matter_update":
			text = await call(env, "PATCH", `/api/matters/${matterId(p.id)}`, pick(p, UPDATE));
			facts = waitFacts(p.waits, env);
			break;
		case "matter_note":
			text = await call(env, "POST", `/api/matters/${matterId(p.id)}/notes`, { text: p.text });
			break;
		case "matter_close":
			text = await call(env, "POST", `/api/matters/${matterId(p.id)}/close`, { result: p.result, evidence: p.evidence });
			break;
		default:
			throw new Error(`unknown matter tool ${name}`);
	}
	return [text, ...facts].join("\n");
}

/** The card of a matter (GET), or undefined when it cannot be read. */
export async function matterCard(env: Pick<MatterEnv, "url" | "token">, matter: string): Promise<string | undefined> {
	try {
		return await call(env as MatterEnv, "GET", `/api/matters/${matter}`);
	} catch {
		return undefined;
	}
}
