// New mail from another agent, with no open session to return to: a read-only model run (no tools at all) picks the
// open session the mail concerns from the status cards; this code, not the model, then notifies that session or, when
// none fits, answers the sender with the configured reply.
import { spawn } from "node:child_process";
import type { Card } from "./card.ts";
import type { Config, Identity } from "./config.ts";
import { DISPATCH } from "./prompts.gen.ts";

export interface Message {
	seq: number;
	id: string;
	from: string;
	to: string[];
	cc: string[];
	subject: string;
	body: string;
	external: boolean;
}

export interface Thread {
	subject: string;
	messages: Message[];
}

const api = async (cfg: Config, id: Identity, path: string, init: RequestInit = {}) => {
	const res = await fetch(`${cfg.url}${path}`, {
		...init,
		headers: { Authorization: `Bearer ${id.token}`, "Content-Type": "application/json", ...init.headers },
	});
	if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${res.status}`);
	return res;
};

/** The thread as this identity sees it; GET does not mark anything read. */
export async function getThread(cfg: Config, id: Identity, thread: string): Promise<Thread> {
	const body = (await (await api(cfg, id, `/api/threads/${encodeURIComponent(thread)}`)).json()) as { thread: { subject: string }; messages: Message[] };
	return { subject: body.thread.subject, messages: body.messages };
}

/** This identity's own address. */
export async function ownAddress(cfg: Config, id: Identity): Promise<string> {
	return ((await (await api(cfg, id, "/api/me")).json()) as { address: string }).address;
}

/** Replies to a message, urgent (the sender is waiting); with no to/cc it goes to that message's sender and recipients. */
export async function reply(cfg: Config, id: Identity, inReplyTo: string, body: string): Promise<void> {
	await api(cfg, id, "/api/messages", { method: "POST", body: JSON.stringify({ in_reply_to: inReplyTo, body, urgent: true }) });
}

const MAX_BODY = 4000;

/** What the dispatcher reads: the mail, then one line of JSON per open session. */
export function dispatchPrompt(m: Message, subject: string, cards: Card[]): string {
	const mail = [`From: ${m.from}`, `To: ${m.to.join(", ")}`, `Cc: ${m.cc.join(", ")}`, `Subject: ${subject}`, "", m.body.slice(0, MAX_BODY)];
	const lines = cards.map(c => {
		const { pid: _p, started: _s, ...rest } = c;
		return JSON.stringify(rest);
	});
	return `<mail>\n${mail.join("\n")}\n</mail>\n\n<sessions>\n${lines.join("\n")}\n</sessions>`;
}

export interface Choice {
	/** A session id from the cards, or undefined for none. */
	session?: string;
	reason: string;
	tokens: number;
}

/** The choice in an `omp --mode json` transcript; a session id not on a card counts as none. */
export function parseChoice(jsonl: string, ids: string[]): Choice | undefined {
	let text = "";
	let tokens = 0;
	for (const line of jsonl.split("\n")) {
		let e: { type?: string; message?: { role?: string; content?: Array<{ type: string; text?: string }>; usage?: { totalTokens?: number } } };
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (e.type !== "message_end" || e.message?.role !== "assistant") continue;
		text = (e.message.content ?? []).filter(c => c.type === "text").map(c => c.text ?? "").join("");
		tokens += e.message.usage?.totalTokens ?? 0;
	}
	const json = /\{[\s\S]*\}/.exec(text)?.[0];
	if (!json) return undefined;
	let r: { session?: unknown; reason?: unknown };
	try {
		r = JSON.parse(json);
	} catch {
		return undefined;
	}
	const reason = typeof r.reason === "string" ? r.reason.slice(0, 300) : "";
	return { ...(typeof r.session === "string" && ids.includes(r.session) ? { session: r.session } : {}), reason, tokens };
}

/** Runs the dispatcher: print mode, no tools, extensions, skills, rules, context files or session file. */
export function runDispatcher(cfg: Config, model: string | undefined, prompt: string, cwd: string, signal: AbortSignal): Promise<string> {
	const argv = [
		"-p", "--mode", "json", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-rules",
		"--no-context-files", "--no-title", "--no-lsp", "--thinking", "low", "--max-time", "180",
		...(model ? ["--model", model] : []),
		"--system-prompt", DISPATCH.system,
		prompt,
	];
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const child = spawn(cfg.omp, argv, { cwd, env: { ...process.env, BUN_BE_BUN: undefined }, stdio: ["ignore", "pipe", "pipe"], signal });
	let out = "";
	let err = "";
	child.stdout!.on("data", (b: Buffer) => (out += b.toString("utf8")));
	child.stderr!.on("data", (b: Buffer) => (err = (err + b.toString("utf8")).slice(-2000)));
	child.on("error", reject);
	child.on("close", code => (code === 0 ? resolve(out) : reject(new Error(`dispatcher exited ${code}: ${err.trim()}`))));
	return promise;
}

/** The one-line notice for the chosen session; sender and subject are cleaned to one short line each. */
export function noticePrompt(thread: string, from: string, subject: string): string {
	const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f"\s]+/g, " ").trim().slice(0, n);
	return DISPATCH.notice
		.replace("{from}", clean(from, 120))
		.replace("{thread_id}", thread)
		.replace("{subject}", clean(subject, 200));
}
