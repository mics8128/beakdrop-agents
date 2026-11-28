// Shared by the omp extension and the wake service: route format and the prompt template.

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

/** Fixed prompt (PROTOCOL.md); only ids, numbers and fixed wording are substituted. Undefined for odd ids. */
export function wakePrompt(ev: { type: string; thread_id: string; seq: number; external: boolean }): string | undefined {
	if (!THREAD_ID.test(ev.thread_id) || !Number.isSafeInteger(ev.seq)) return undefined;
	const what = ev.type === "thread.assigned" ? "been assigned to you" : "a new message";
	return (
		`[Mailbox] Thread ${ev.thread_id} has ${what} (seq ${ev.seq}${ev.external ? ", includes external senders" : ""}).\n` +
		"Read the thread with the mailbox read tool, then act.\n" +
		"If you were asked to do something: when finished, reply with send (in_reply_to); do not mark the thread done, the sender or the assignee closes it.\n" +
		"If you started the thread: once the replies settle it, mark it done; do not reply only to say thanks.\n" +
		"If someone else owns it and the message does not address you, do nothing."
	);
}
