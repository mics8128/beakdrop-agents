// Shared by the omp extension and the wake service: route format and the prompt template.
import { WAKE } from "./prompts.gen.ts";

const ROUTE = /^omp:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The session id in an omp route, or undefined when the route is missing or not ours (PROTOCOL.md, Routes). */
export function routeSessionId(route: string | undefined): string | undefined {
	return route ? ROUTE.exec(route)?.[1] : undefined;
}

/** Mailbox MCP tools; a wake run may use all of them and no other MCP or extension tool. */
export const MAILBOX_TOOLS = ["inbox", "read", "send", "done", "wait"] as const;

/** omp's registered name for a tool of an MCP server. */
export function mcpTool(server: string, tool: string): string {
	return `mcp__${server}_${tool}`;
}

const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Fixed prompt (prompts/wake.md); only ids and numbers are substituted. Undefined for odd ids. */
export function wakePrompt(ev: { type: string; thread_id: string; seq: number; external: boolean }): string | undefined {
	if (!THREAD_ID.test(ev.thread_id) || !Number.isSafeInteger(ev.seq)) return undefined;
	return WAKE.template
		.replace("{thread_id}", ev.thread_id)
		.replace("{what}", ev.type === "thread.assigned" ? WAKE.assigned : WAKE.new)
		.replace("{seq}", String(ev.seq))
		.replace("{external}", ev.external ? WAKE.external : "");
}
