import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const CONFIG_FILE = process.env.BEAKDROP_CONFIG || join(homedir(), ".config", "beakdrop", "omp-beakdrop.json");

export interface Identity {
	agent: string;
	/** Mailbox token, from `token` or read from `tokenFile`. */
	token: string;
	/** omp MCP server name of this identity's mailbox; tools are mcp__<server>_read etc. */
	mcpServer: string;
	/** Resume only sessions whose cwd is under one of these; new sessions start in roots[0]. */
	roots: string[];
	/** Built-in omp tools allowed besides the mailbox tools, per policy. */
	tools: { internal: string[]; external: string[] };
	/** Minutes between unread-mail checks; overrides Config.pollMinutes. 0 = off. */
	pollMinutes?: number;
	/**
	 * New mail from another agent goes to the open session it concerns (status cards, dispatch.ts) instead of a new
	 * run. `reply` answers the sender when no open session fits; `model` is the dispatcher's model (default: omp's).
	 */
	dispatch?: { reply: string; model?: string };
}

export interface Config {
	url: string;
	/** Absolute path of the omp binary. */
	omp: string;
	identities: Identity[];
	stateFile: string;
	sessionsDir: string;
	maxConcurrent: number;
	/** Seconds per wake run (omp --max-time). */
	maxTime: number;
	/** Minutes between unread-mail checks per identity (core default 30); 0 = off. */
	pollMinutes?: number;
	/** Markdown file with the people table and group members; matter waits are checked against it (facts only). */
	directoryFile?: string;
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL = /^[A-Za-z0-9_]{1,64}$/;

function fail(msg: string): never {
	throw new Error(`${CONFIG_FILE}: ${msg}`);
}

function strings(v: unknown, what: string, test: (s: string) => boolean): string[] {
	if (!Array.isArray(v) || !v.every(s => typeof s === "string" && test(s))) fail(`${what} must be a list of valid strings`);
	return v as string[];
}

/** Refuses files readable by others: they hold tokens. */
function readPrivate(file: string): string {
	if ((statSync(file).mode & 0o077) !== 0) throw new Error(`${file}: must not be readable by group or others (chmod 600)`);
	return readFileSync(file, "utf8");
}

/** Reads and validates the service configuration. */
export function loadConfig(file = CONFIG_FILE): Config {
	const raw = JSON.parse(readPrivate(file)) as Record<string, any>;
	if (typeof raw.url !== "string" || !/^https?:\/\/[^/]+$/.test(raw.url.replace(/\/$/, ""))) fail("url must be the mailbox base URL");
	if (typeof raw.omp !== "string" || !isAbsolute(raw.omp)) fail("omp must be the absolute path of the omp binary");
	if (!Array.isArray(raw.identities) || raw.identities.length === 0) fail("identities must list at least one identity");
	const poll = (v: unknown, what: string) => {
		if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) fail(`${what} must be a number >= 0`);
		return v as number | undefined;
	};
	const identities = raw.identities.map((r: Record<string, any>, i: number): Identity => {
		if (typeof r.agent !== "string" || !NAME.test(r.agent)) fail(`identities[${i}].agent is invalid`);
		if ((r.token === undefined) === (r.tokenFile === undefined)) fail(`identities[${i}] needs exactly one of token and tokenFile`);
		if (r.token !== undefined && (typeof r.token !== "string" || r.token === "")) fail(`identities[${i}].token is invalid`);
		if (r.tokenFile !== undefined && (typeof r.tokenFile !== "string" || !isAbsolute(r.tokenFile))) fail(`identities[${i}].tokenFile must be an absolute path`);
		const token: string = r.token ?? readPrivate(r.tokenFile).trim();
		if (token === "") fail(`identities[${i}].tokenFile is empty`);
		const mcpServer = r.mcpServer ?? "msg";
		if (typeof mcpServer !== "string" || !NAME.test(mcpServer)) fail(`identities[${i}].mcpServer is invalid`);
		const roots = strings(r.roots, `identities[${i}].roots`, isAbsolute);
		if (roots.length === 0) fail(`identities[${i}].roots must not be empty`);
		const tools = r.tools ?? {};
		const pollMinutes = poll(r.pollMinutes, `identities[${i}].pollMinutes`);
		const d = r.dispatch;
		if (d !== undefined && (typeof d !== "object" || d === null || typeof d.reply !== "string" || d.reply.trim() === "" || (d.model !== undefined && (typeof d.model !== "string" || d.model === "")))) {
			fail(`identities[${i}].dispatch needs a non-empty reply and an optional model name`);
		}
		return {
			...(pollMinutes === undefined ? {} : { pollMinutes }),
			...(d === undefined ? {} : { dispatch: { reply: d.reply, ...(d.model === undefined ? {} : { model: d.model }) } }),
			agent: r.agent,
			token,
			mcpServer,
			roots: roots.map(p => p.replace(/\/+$/, "") || "/"),
			tools: {
				internal: strings(tools.internal ?? ["read", "grep", "glob"], `identities[${i}].tools.internal`, s => TOOL.test(s)),
				external: strings(tools.external ?? [], `identities[${i}].tools.external`, s => TOOL.test(s)),
			},
		};
	});
	const num = (v: unknown, dflt: number, what: string) => {
		const n = v ?? dflt;
		if (typeof n !== "number" || !Number.isInteger(n) || n < 1) fail(`${what} must be a positive integer`);
		return n;
	};
	const path = (v: unknown, dflt: string, what: string) => {
		const p = v ?? dflt;
		if (typeof p !== "string" || !isAbsolute(p)) fail(`${what} must be an absolute path`);
		return p;
	};
	return {
		url: raw.url.replace(/\/$/, ""),
		omp: raw.omp,
		identities,
		stateFile: path(raw.stateFile, join(homedir(), ".local", "state", "beakdrop", "omp-beakdrop.json"), "stateFile"),
		sessionsDir: path(raw.sessionsDir, join(homedir(), ".omp", "agent", "sessions"), "sessionsDir"),
		maxConcurrent: num(raw.maxConcurrent, 2, "maxConcurrent"),
		maxTime: num(raw.maxTime, 1800, "maxTime"),
		pollMinutes: poll(raw.pollMinutes, "pollMinutes"),
		...(raw.directoryFile === undefined ? {} : { directoryFile: path(raw.directoryFile, "", "directoryFile") }),
	};
}

/** MCP server names for the extension; never throws (no config means the default "msg"). */
export function mailboxServers(file = CONFIG_FILE): string[] {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as { identities?: Array<{ mcpServer?: unknown }> };
		const names = (raw.identities ?? []).map(i => i.mcpServer ?? "msg").filter((s): s is string => typeof s === "string" && NAME.test(s));
		return names.length > 0 ? [...new Set(names)] : ["msg"];
	} catch {
		return ["msg"];
	}
}
