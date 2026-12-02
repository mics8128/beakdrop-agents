// Status cards: each open interactive session keeps one small JSON file describing what it works on, so the wake
// service's dispatcher can hand new mail to the session it concerns. One file per session (no shared file, no lock),
// written atomically (temp file + rename). A card counts only while its process lives: pid plus the process start
// time (a reused pid has another start time); a dead card is deleted by whoever reads it.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const CARD_DIR = join(homedir(), ".local", "state", "beakdrop", "sessions");

export interface Card {
	session: string;
	pid: number;
	/** Process start time as `ps -o lstart=` prints it; with pid it identifies the process. */
	started: string;
	/** herdr terminal id and name, when the session runs in herdr. */
	herdr?: { id: string; name?: string };
	cwd: string;
	repo?: string;
	branch?: string;
	/** One line: the brief's title, else the first user message. */
	task: string;
	/** Recent activity, newest first: files edited, directories worked in, hosts reached, mailboxes written to, subjects of mail sent. */
	files: string[];
	dirs: string[];
	hosts: string[];
	peers: string[];
	mail: string[];
	updatedAt: string;
}

const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `ps -o lstart=` for a pid, in the C locale and UTC so every process prints the same text; undefined when no such process. */
export function processStart(pid: number): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
		return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
	} catch {
		return undefined;
	}
}

export function cardPath(session: string, dir = CARD_DIR): string {
	return join(dir, `${session}.json`);
}

export function writeCard(card: Card, dir = CARD_DIR): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = cardPath(card.session, dir);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(card), { mode: 0o600 });
	renameSync(tmp, file);
}

export function removeCard(session: string, dir = CARD_DIR): void {
	rmSync(cardPath(session, dir), { force: true });
}

/** Cards of sessions whose process still runs; cards of dead processes (or unreadable ones) are deleted. */
export function liveCards(dir = CARD_DIR, startOf = processStart): Card[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const out: Card[] = [];
	for (const n of names) {
		if (!n.endsWith(".json")) continue;
		const file = join(dir, n);
		let c: Card | undefined;
		try {
			c = JSON.parse(readFileSync(file, "utf8")) as Card;
		} catch {}
		if (c && SID.test(c.session) && `${c.session}.json` === n && typeof c.started === "string" && startOf(c.pid) === c.started) out.push(c);
		else rmSync(file, { force: true });
	}
	return out;
}

/** The title of a brief attached as `<file name="…">` with a `# ` heading, else the first line; at most 160 chars. */
export function taskLine(firstUserText: string): string {
	const brief = /<file name="[^"]*">\s*#\s+([^\n]+)/.exec(firstUserText)?.[1];
	const line = brief ?? firstUserText.split("\n").find(l => l.trim() !== "") ?? "";
	return line.trim().slice(0, 160);
}

const KEEP = 8;

function push(list: string[], v: string): void {
	const i = list.indexOf(v);
	if (i >= 0) list.splice(i, 1);
	list.unshift(v);
	if (list.length > KEEP) list.length = KEEP;
}

export class Activity {
	files: string[] = [];
	dirs: string[] = [];
	hosts: string[] = [];
	peers: string[] = [];
	mail: string[] = [];

	constructor(private cwd: string) {}

	note(tool: string, input: Record<string, unknown>): void {
		const abs = (p: string) => (isAbsolute(p) || p.startsWith("~") ? p : resolve(this.cwd, p));
		if ((tool === "write" || tool === "ast_edit") && typeof input.path === "string") push(this.files, abs(input.path));
		if (tool === "edit" && typeof input.input === "string") {
			for (const m of input.input.matchAll(/^\[(.+?)#[0-9A-F]{4}\]/gm)) push(this.files, abs(m[1]!));
		}
		if (tool === "bash" && typeof input.command === "string") {
			const cmd = input.command;
			const remote: string[] = [];
			for (const m of cmd.matchAll(/\b(?:ssh|scp|rsync)\s+(?:-\S+\s+(?:\S+\s+)?)*?([A-Za-z0-9][\w.-]*@)?([A-Za-z0-9][\w.-]*)(?=[\s:'"]|$)/g)) remote.push(m[2]!);
			for (const m of cmd.matchAll(/\bhc\s+(?:exec|file\s+\w+)\s+--on\s+([\w.-]+)/g)) remote.push(m[1]!);
			for (const h of remote) push(this.hosts, h);
			for (const m of cmd.matchAll(/\b(?:cd|git\s+-C)\s+([~/][^\s;&|'"\\)]+)/g)) push(this.dirs, m[1]!);
			const at = remote[0] ? `${remote[0]}:` : "";
			// Files touched on another host never show up as edit/write calls: keep the system paths its command names.
			if (at) for (const m of cmd.matchAll(/(?<![\w.~-])\/(?:home|etc|opt|srv|var|usr|root)\/[^\s;&|'"`\\)<>]+/g)) push(this.files, at + m[0]);
			for (const m of cmd.matchAll(/\bopenclaw\s+config\s+set\s+([\w.[\]-]+)/g)) push(this.files, `${at}openclaw config ${m[1]}`);
			if (/\bmcp__\w+_send\b/.test(cmd)) {
				for (const m of cmd.matchAll(/--(?:to|cc)(?:=|\s+)((?:['"]?[^\s'"-][^\s'"]*@[^\s'"]+['"]?\s*)+)/g)) {
					for (const a of m[1]!.matchAll(/[^\s'",]+@[^\s'",]+/g)) push(this.peers, a[0].replace(/@.*/, ""));
				}
				const s = /--subject(?:=|\s+)(?:'([^']*)'|"((?:[^"\\]|\\.)*)"|([^\s'"]+))/.exec(cmd);
				const subject = (s?.[1] ?? s?.[2]?.replace(/\\(.)/g, "$1") ?? s?.[3] ?? "").trim();
				if (subject) push(this.mail, subject.slice(0, 120));
			}
		}
		if (/^mcp__\w+_send$/.test(tool)) {
			for (const k of ["to", "cc"] as const) {
				const v = input[k];
				for (const a of Array.isArray(v) ? v : []) if (typeof a === "string") push(this.peers, a.replace(/@.*/, ""));
			}
			if (typeof input.subject === "string" && input.subject.trim() !== "") push(this.mail, input.subject.trim().slice(0, 120));
		}
	}
}
