// omp extension: attaches this conversation's route to mailbox read (and send, if the server offers it).
// The value the model supplied is always replaced. Runs started by the wake service (BEAKDROP_WAKE=1) also send
// route_replace on read, so a forked or newly started conversation takes the thread over.
// It registers the six matter_* tools (core/src/matter.ts) and, in a wake run for a matter (BEAKDROP_MATTER), adds the
// matter to mailbox sends.
// It appends the Mailbox rules (prompts/rules.md) to the system prompt of every turn.
// In an interactive (TUI) main session it also listens on the session's socket, so the wake service can deliver mail
// straight into the open conversation (direct.ts), and keeps the session's status card (card.ts) for the dispatcher:
// written at start and after every turn, deleted at shutdown. A thread the dispatcher hands over is claimed on the
// first read (route_replace), so replies come back here.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Config, Identity } from "./config.ts";
import { Activity, CARD_DIR, processStart, removeCard, taskLine, writeCard } from "./card.ts";
import { MATTER_ID, MATTER_TOOLS, runMatterTool } from "../../core/src/matter.ts";
import { loadConfig, mailboxServers } from "./config.ts";
import { serve, type Delivery } from "./direct.ts";
import { RULES } from "./prompts.gen.ts";
import { mcpTool } from "./route.ts";
import { underRoots } from "./run.ts";

// Minimal shape of omp's ExtensionAPI used here; omp provides the real object at load time.
interface ToolCallEvent {
	toolName: string;
	input: Record<string, unknown>;
}
export interface Ctx {
	sessionManager: { getSessionId(): string; getCwd?(): string; getEntries?(): unknown[] };
	agent?: { kind: "main" | "sub" };
	mode?: string;
	cwd?: string;
	isIdle?(): boolean;
}
type SessionEvent = "session_start" | "session_switch" | "session_branch" | "session_shutdown";
export interface Pi {
	on(event: "tool_call", handler: (event: ToolCallEvent, ctx: Ctx) => Promise<unknown> | unknown): void;
	on(event: SessionEvent | "turn_end", handler: (event: unknown, ctx: Ctx) => Promise<unknown> | unknown): void;
	on(event: "before_agent_start", handler: (event: { systemPrompt: string[] }) => { systemPrompt: string[] }): void;
	sendUserMessage(text: string, options?: { deliverAs?: "followUp" }): void;
	registerTool(tool: OmpTool): void;
}
export interface OmpTool {
	name: string;
	label: string;
	description: string;
	parameters: object;
	execute(id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: Ctx): Promise<{ content: Array<{ type: "text"; text: string }>; details: object }>;
}

/** The system prompt with the Mailbox rules appended once (handlers may see a prompt that already has them). */
export function withRules(systemPrompt: string[]): { systemPrompt: string[] } {
	return { systemPrompt: systemPrompt.includes(RULES) ? systemPrompt : [...systemPrompt, RULES] };
}

export function routeInput(
	event: ToolCallEvent,
	ctx: Ctx,
	servers: string[],
	wake: boolean,
	claimed?: Set<string>,
	matter?: string,
): { input: Record<string, unknown> } | undefined {
	const server = servers.find(s => event.toolName === mcpTool(s, "read") || event.toolName === mcpTool(s, "send"));
	if (server === undefined) return undefined;
	const { route: _r, route_replace: _rr, ...input } = event.input;
	if (matter && event.toolName === mcpTool(server, "send")) input.matter = matter;
	// A subagent's session is not a conversation the service can resume: send no route from it.
	if (ctx.agent?.kind === "sub") return { input };
	input.route = `omp:${ctx.sessionManager.getSessionId()}`;
	if (event.toolName === mcpTool(server, "read") && (wake || (typeof input.id === "string" && claimed?.delete(input.id)))) input.route_replace = true;
	return { input };
}

/** Only an interactive main session takes direct delivery; print runs (incl. wake runs) and subagents do not. */
export function listensForMail(ctx: Ctx, wake: boolean): boolean {
	return !wake && ctx.mode === "tui" && ctx.agent?.kind !== "sub";
}

function run(cmd: string, args: string[], cwd?: string): Promise<string | undefined> {
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	execFile(cmd, args, { cwd, timeout: 3000, encoding: "utf8" }, (err, out) => resolve(err ? undefined : out.trim() || undefined));
	return promise;
}

/** herdr's name for this terminal (hc may not be on omp's PATH). */
async function herdrName(id: string): Promise<string | undefined> {
	for (const hc of ["hc", join(homedir(), ".local", "bin", "hc")]) {
		const out = await run(hc, ["get", id]);
		if (!out) continue;
		try {
			const name = (JSON.parse(out) as { name?: unknown }).name;
			return typeof name === "string" && name !== "" ? name : undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

interface Entry {
	type?: string;
	message?: { role?: string; content?: Array<{ type?: string; text?: string; name?: string; arguments?: Record<string, unknown> }> | string };
}

/** The first user message and the activity so far, from the session's entries (a resumed session has history). */
function seed(entries: unknown[], activity: Activity): string {
	let first = "";
	for (const e of entries as Entry[]) {
		const m = e?.type === "message" ? e.message : undefined;
		if (!m) continue;
		const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
		if (m.role === "user" && !first) first = parts.map(c => c.text ?? "").join("");
		if (m.role === "assistant") for (const c of parts) if (c.type === "toolCall" && c.name) activity.note(c.name, c.arguments ?? {});
	}
	return first;
}

export default function beakdrop(pi: Pi): void {
	install(pi);
}

/** The identity whose roots contain `cwd`, else the only one; the matter tools call the server as that identity. */
export function identityFor(cfg: Config, cwd: string): Identity {
	const id = cfg.identities.find(i => underRoots(cwd, i.roots)) ?? (cfg.identities.length === 1 ? cfg.identities[0] : undefined);
	if (!id) throw new Error(`no identity of the config has ${cwd} under its roots`);
	return id;
}

export function install(pi: Pi, socketDir?: string, cardDir = CARD_DIR): void {
	const servers = mailboxServers();
	const wake = process.env.BEAKDROP_WAKE === "1";
	const matter = wake && MATTER_ID.test(process.env.BEAKDROP_MATTER ?? "") ? process.env.BEAKDROP_MATTER : undefined;
	for (const t of MATTER_TOOLS) {
		pi.registerTool({
			label: "Matter",
			...t,
			async execute(_id, params, _signal, _update, ctx) {
				const cfg = loadConfig();
				const id = identityFor(cfg, ctx.cwd ?? ctx.sessionManager.getCwd?.() ?? process.cwd());
				const text = await runMatterTool(t.name, params, {
					url: cfg.url,
					token: id.token,
					// A subagent's session is not a conversation the service can resume: no origin from it.
					...(ctx.agent?.kind === "sub" ? {} : { origin: `omp:${ctx.sessionManager.getSessionId()}` }),
					directoryFile: cfg.directoryFile,
					directoryCache: join(dirname(cfg.stateFile), "directory-good.json"),
				});
				return { content: [{ type: "text", text }], details: {} };
			},
		});
	}
	const claimed = new Set<string>();
	pi.on("tool_call", (event, ctx) => {
		open?.activity.note(event.toolName, event.input);
		return routeInput(event, ctx, servers, wake, claimed, matter);
	});
	pi.on("before_agent_start", (event) => withRules(event.systemPrompt));

	let ctxNow: Ctx | undefined;
	let open: { sid: string; close: () => void; activity: Activity; task: string; started: string; herdr?: { id: string; name?: string } } | undefined;
	// Idle: start a turn now. Busy: a follow-up runs after the current turn (a queued follow-up alone does not start one).
	const deliverPrompt = (d: Delivery) => {
		if (d.dispatched) claimed.add(d.thread);
		pi.sendUserMessage(d.prompt, ctxNow?.isIdle?.() === false ? { deliverAs: "followUp" } : undefined);
	};
	const card = async () => {
		const o = open;
		if (!o || !ctxNow) return;
		const cwd = ctxNow.cwd ?? ctxNow.sessionManager.getCwd?.() ?? process.cwd();
		if (!o.task) o.task = taskLine(seed(ctxNow.sessionManager.getEntries?.() ?? [], new Activity(cwd)));
		const [repo, branch] = await Promise.all([run("git", ["rev-parse", "--show-toplevel"], cwd), run("git", ["branch", "--show-current"], cwd)]);
		if (open !== o) return; // closed meanwhile: its card is gone and must stay gone
		const { files, dirs, hosts, peers, mail } = o.activity;
		writeCard(
			{ session: o.sid, pid: process.pid, started: o.started, ...(o.herdr ? { herdr: o.herdr } : {}), cwd, ...(repo ? { repo } : {}), ...(branch ? { branch } : {}), task: o.task, files, dirs, hosts, peers, mail, updatedAt: new Date().toISOString() },
			cardDir,
		);
	};
	const follow = async (ctx: Ctx | undefined) => {
		ctxNow = ctx;
		const sid = ctx && listensForMail(ctx, wake) ? ctx.sessionManager.getSessionId() : undefined;
		if (open?.sid === sid) return;
		if (open) {
			open.close();
			removeCard(open.sid, cardDir);
			open = undefined;
		}
		if (!sid || !ctx) return;
		let close: () => void;
		try {
			close = await serve(sid, deliverPrompt, socketDir);
		} catch {
			return; // no direct delivery for this session; the wake service resumes it instead
		}
		// The session may have changed while listen was pending.
		if (ctxNow?.sessionManager.getSessionId() !== sid || open) return close();
		const started = processStart(process.pid);
		if (!started) return void (open = { sid, close, activity: new Activity(""), task: "", started: "" }); // no card without a start time
		const cwd = ctx.cwd ?? ctx.sessionManager.getCwd?.() ?? process.cwd();
		const activity = new Activity(cwd);
		const task = taskLine(seed(ctx.sessionManager.getEntries?.() ?? [], activity));
		const id = process.env.HC_TERMINAL_ID;
		open = { sid, close, activity, task, started, ...(id ? { herdr: { id } } : {}) };
		const o = open;
		if (id) void herdrName(id).then(name => name && o.herdr && (o.herdr.name = name));
		await card();
	};
	for (const ev of ["session_start", "session_switch", "session_branch"] as const) pi.on(ev, (_e, ctx) => follow(ctx));
	pi.on("turn_end", (_e, ctx) => {
		ctxNow = ctx;
		if (open?.started) return card().catch(() => {});
	});
	pi.on("session_shutdown", () => follow(undefined));
}
