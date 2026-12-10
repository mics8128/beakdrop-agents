// Matter (事) tools shared by the plugins: the tool definitions, the REST calls and the facts appended to a
// response. The server's `text` is returned as is; this module adds facts and refuses only waits on names outside
// the who list (找誰.md people and internal mailboxes).
import { type Directory, type Loaded, loadDirectory, namesLine, runWhoTool, sourceLine, unknownWaiters } from "./directory.ts";

export const MATTER_ID = /^T[0-9]{1,9}$/;

/** What a plugin knows about the caller; `fetch` is replaceable for tests. */
export interface MatterEnv {
	url: string;
	token: string;
	/** Conversation the call comes from (recorded as the matter's origin), and the run id. */
	origin?: string;
	originRun?: string;
	/** People and group directory (找誰.md, see parseDirectory); unset: waits are not checked. */
	directoryFile?: string;
	/** The last copy of directoryFile that passed its check; unset: no copy. */
	directoryCache?: string;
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
		who: s("Who the matter waits on: a name in who_directory list, an internal mailbox, or 其他:<name> (not checked)"),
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
		description: "Adds a log entry to a matter. Arguments: id, text (both required, nothing else). Anyone may; a note from outside the owner's department notifies the owner.",
		parameters: obj({ id, text: s("Log entry") }, ["id", "text"]),
	},
	{
		name: "matter_close",
		description: "Closes a matter. Arguments: id, result (done or cancelled), evidence (all three required). Only the owner or requester may; a matter with an origin reports back to its creator.",
		parameters: obj({ id, result: { ...s("done or cancelled"), enum: ["done", "cancelled"] }, evidence: s("Evidence for done, or the reason for cancelled") }, ["id", "result", "evidence"]),
	},
	{
		name: "who_directory",
		description: "The who list (找誰.md people, LINE group members, internal mailboxes) that matter waits are checked against, or the check of the current 找誰.md file.",
		parameters: obj(
			{
				action: { ...s("list: the who list; check: problems of the current 找誰.md file"), enum: ["list", "check"] },
				name: s("With list: only this name (person, real name or mailbox)"),
			},
			["action"],
		),
	},
];

/** One-line description of the tools for a plugin's prompt guidance. */
export const MATTER_GUIDANCE = "Matters (事, T numbers) are shared work items on the mailbox server: matter_add(title, due, next, …), matter_list, matter_get(id), matter_update(id, …), matter_note(id, text), matter_close(id, result: done|cancelled, evidence); who_directory lists the names a wait may use.";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Facts about the waits of a call: people outside the group of a session place, and places outside the department's sessions. */
export function waitFacts(waits: unknown, env: MatterEnv, dir?: Directory): string[] {
	if (!Array.isArray(waits)) return [];
	const out: string[] = [];
	for (const w of waits) {
		const who = str((w as Record<string, unknown>)?.who);
		const where = str((w as Record<string, unknown>)?.where);
		const key = where.startsWith("session:") ? where.slice(8) : undefined;
		if (key && env.sessions && !env.sessions.has(key)) out.push(`${where} 不在本部門的對話清單`);
		const name = dir && who ? [...dir.people.keys()].find((k) => k.toLowerCase() === who.toLowerCase()) : undefined;
		const gid = name && key ? /:group:([0-9a-z]+)$/i.exec(key)?.[1] : undefined;
		const g = gid ? dir!.groups.get(gid) : undefined;
		const real = name ? dir!.people.get(name)!.real.split("（")[0].trim() : undefined;
		const has = (m: string[]) => m.includes(name!) || (!!real && m.includes(real));
		if (g && !has(g.members)) {
			const at = [...dir!.groups.values()].filter((x) => has(x.members)).map((x) => x.name);
			out.push(`${name} 不在「${g.name}」群（找誰.md 成員）；他在：${at.join("、") || "（名冊上沒有他在的群）"}`);
		}
	}
	return out;
}

/** Loads the who list for a call with waits; throws when a wait names someone outside it. Returns the facts to append. */
async function checkWaits(waits: unknown, env: MatterEnv): Promise<{ facts: string[]; dir?: Directory }> {
	if (!Array.isArray(waits) || !env.directoryFile) return { facts: [] };
	const l: Loaded = await loadDirectory(env);
	const unknown = unknownWaiters(waits, l);
	if (unknown === undefined) return { facts: [`名單無法取得，等待沒有核對（${sourceLine(l)}）`], dir: l.dir };
	if (unknown.length > 0) throw new Error(`等待的人${unknown.map((u) => `「${u}」`).join("、")}不在名單。${namesLine(l)}；其他: 開頭不核對名單`);
	return { facts: l.source === "cache" ? [sourceLine(l)] : [], dir: l.dir };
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

/** Runs a matter tool; returns the server's text with any facts appended. Throws for what the server refuses and for waits outside the who list. */
export async function runMatterTool(name: string, p: Record<string, unknown>, env: MatterEnv): Promise<string> {
	let text: string;
	let facts: string[] = [];
	switch (name) {
		case "matter_add": {
			const c = await checkWaits(p.waits, env);
			text = await call(env, "POST", "/api/matters", { ...pick(p, ADD), ...(env.origin ? { origin: env.origin } : {}), ...(env.originRun ? { origin_run: env.originRun } : {}) });
			facts = [...c.facts, ...waitFacts(p.waits, env, c.dir)];
			break;
		}
		case "matter_list": {
			const q = new URLSearchParams(Object.entries(pick(p, LIST)).map(([k, v]) => [k, String(v)]));
			if (p.overdue === true) q.set("overdue", "1");
			text = await call(env, "GET", `/api/matters?${q}`);
			break;
		}
		case "matter_get":
			text = await call(env, "GET", `/api/matters/${matterId(p.id)}`);
			break;
		case "matter_update": {
			const c = await checkWaits(p.waits, env);
			text = await call(env, "PATCH", `/api/matters/${matterId(p.id)}`, pick(p, UPDATE));
			facts = [...c.facts, ...waitFacts(p.waits, env, c.dir)];
			break;
		}
		case "matter_note":
			text = await call(env, "POST", `/api/matters/${matterId(p.id)}/notes`, { text: p.text });
			break;
		case "matter_close":
			text = await call(env, "POST", `/api/matters/${matterId(p.id)}/close`, { result: p.result, evidence: p.evidence });
			break;
		case "who_directory":
			return runWhoTool(p, env);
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
