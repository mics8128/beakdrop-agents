// omp extension: attaches this conversation's route to mailbox read (and send, if the server offers it).
// The value the model supplied is always replaced. Runs started by the wake service (BEAKDROP_WAKE=1) also send
// route_replace on read, so a forked or newly started conversation takes the thread over.
// It appends the Mailbox rules (prompts/rules.md) to the system prompt of every turn.
// In an interactive (TUI) main session it also listens on the session's socket, so the wake service can deliver mail
// straight into the open conversation (direct.ts).
import { mailboxServers } from "./config.ts";
import { serve } from "./direct.ts";
import { RULES } from "./prompts.gen.ts";
import { mcpTool } from "./route.ts";

// Minimal shape of omp's ExtensionAPI used here; omp provides the real object at load time.
interface ToolCallEvent {
	toolName: string;
	input: Record<string, unknown>;
}
export interface Ctx {
	sessionManager: { getSessionId(): string };
	agent?: { kind: "main" | "sub" };
	mode?: string;
	isIdle?(): boolean;
}
type SessionEvent = "session_start" | "session_switch" | "session_branch" | "session_shutdown";
export interface Pi {
	on(event: "tool_call", handler: (event: ToolCallEvent, ctx: Ctx) => Promise<unknown> | unknown): void;
	on(event: SessionEvent, handler: (event: unknown, ctx: Ctx) => Promise<unknown> | unknown): void;
	on(event: "before_agent_start", handler: (event: { systemPrompt: string[] }) => { systemPrompt: string[] }): void;
	sendUserMessage(text: string, options?: { deliverAs?: "followUp" }): void;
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
): { input: Record<string, unknown> } | undefined {
	const server = servers.find(s => event.toolName === mcpTool(s, "read") || event.toolName === mcpTool(s, "send"));
	if (server === undefined) return undefined;
	const { route: _r, route_replace: _rr, ...input } = event.input;
	// A subagent's session is not a conversation the service can resume: send no route from it.
	if (ctx.agent?.kind === "sub") return { input };
	input.route = `omp:${ctx.sessionManager.getSessionId()}`;
	if (wake && event.toolName === mcpTool(server, "read")) input.route_replace = true;
	return { input };
}

/** Only an interactive main session takes direct delivery; print runs (incl. wake runs) and subagents do not. */
export function listensForMail(ctx: Ctx, wake: boolean): boolean {
	return !wake && ctx.mode === "tui" && ctx.agent?.kind !== "sub";
}

export default function beakdrop(pi: Pi): void {
	install(pi);
}

export function install(pi: Pi, socketDir?: string): void {
	const servers = mailboxServers();
	const wake = process.env.BEAKDROP_WAKE === "1";
	pi.on("tool_call", (event, ctx) => routeInput(event, ctx, servers, wake));
	pi.on("before_agent_start", (event) => withRules(event.systemPrompt));

	let ctxNow: Ctx | undefined;
	let open: { sid: string; close: () => void } | undefined;
	// Idle: start a turn now. Busy: a follow-up runs after the current turn (a queued follow-up alone does not start one).
	const deliverPrompt = (prompt: string) =>
		pi.sendUserMessage(prompt, ctxNow?.isIdle?.() === false ? { deliverAs: "followUp" } : undefined);
	const follow = async (ctx: Ctx | undefined) => {
		ctxNow = ctx;
		const sid = ctx && listensForMail(ctx, wake) ? ctx.sessionManager.getSessionId() : undefined;
		if (open?.sid === sid) return;
		open?.close();
		open = undefined;
		if (!sid) return;
		let close: () => void;
		try {
			close = await serve(sid, deliverPrompt, socketDir);
		} catch {
			return; // no direct delivery for this session; the wake service resumes it instead
		}
		// The session may have changed while listen was pending.
		if (ctxNow?.sessionManager.getSessionId() !== sid || open) return close();
		open = { sid, close };
	};
	for (const ev of ["session_start", "session_switch", "session_branch"] as const) pi.on(ev, (_e, ctx) => follow(ctx));
	pi.on("session_shutdown", () => follow(undefined));
}
