// omp extension: attaches this conversation's route to mailbox read (and send, if the server offers it).
// The value the model supplied is always replaced. Runs started by the wake service (BEAKDROP_WAKE=1) also send
// route_replace on read, so a forked or newly started conversation takes the thread over.
import { mailboxServers } from "./config.ts";
import { mcpTool } from "./route.ts";

// Minimal shape of omp's ExtensionAPI used here; omp provides the real object at load time.
interface ToolCallEvent {
	toolName: string;
	input: Record<string, unknown>;
}
interface Ctx {
	sessionManager: { getSessionId(): string };
	agent?: { kind: "main" | "sub" };
}
interface Pi {
	on(event: "tool_call", handler: (event: ToolCallEvent, ctx: Ctx) => Promise<unknown> | unknown): void;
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

export default function beakdrop(pi: Pi): void {
	const servers = mailboxServers();
	const wake = process.env.BEAKDROP_WAKE === "1";
	pi.on("tool_call", (event, ctx) => routeInput(event, ctx, servers, wake));
}
