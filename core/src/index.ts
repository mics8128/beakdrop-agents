// Beakdrop wake core: one pull connection per agent identity, cursor + queue in a state file, coalescing, retries.
// It never runs an agent itself; each plugin supplies `trigger`. Runs on Node >= 22 and Bun. Contract: ../../PROTOCOL.md
// Plugins import this file by relative path and bundle it; core is not published on its own.

/** Wake protocol version this core speaks (sent as X-Wake-Protocol). */
export const PROTOCOL_VERSION = 1;

export type WakeEventType = "message.created" | "thread.assigned" | "thread.done";

/** One event from GET /api/wake/events; `id` comes from the SSE `id:` line, the rest from `data:`. */
export interface WakeEvent {
	id: number;
	type: WakeEventType;
	agent: string;
	thread_id: string;
	seq: number;
	message_id?: string;
	external: boolean;
	route?: string;
}

/** Shared part of every plugin's configuration. Plugins add their own fields next to these. */
export interface CoreConfig {
	/** Mailbox base URL, e.g. "https://mail.example.com" (no trailing slash). */
	url: string;
	/** One entry per agent identity on this machine; each gets its own connection. */
	identities: Array<{ agent: string; token: string }>;
}

/** "ok": done, drop it from the queue. "retry": try again after 1, 5, 15 minutes, then give up and log. */
export type TriggerResult = "ok" | "retry";

export interface Logger {
	info(msg: string, fields?: Record<string, unknown>): void;
	warn(msg: string, fields?: Record<string, unknown>): void;
	error(msg: string, fields?: Record<string, unknown>): void;
}

export interface WakeOptions extends CoreConfig {
	/** Sent as X-Wake-Client, "<plugin-name>/<version>", e.g. "omp-beakdrop/1.0.0". */
	client: string;
	/** Absolute path of the JSON state file; keep it outside the install directory so reinstalls keep it. */
	stateFile: string;
	/**
	 * Starts one agent turn for a message.created or thread.assigned event (thread.done never reaches it; core uses it
	 * to cancel queued work). Resolve after the turn is handed off or finished; `signal` aborts on stop().
	 * Runs for the same conversation never overlap: a new event during a run queues one more run after it.
	 */
	trigger(event: WakeEvent, signal: AbortSignal): Promise<TriggerResult>;
	/** Conversation a run belongs to, for the no-overlap rule. Default: event.route ?? event.thread_id. */
	conversation?(event: WakeEvent): string;
	/** Machine-wide limit on concurrent triggers. Default 2; OpenClaw passes Infinity (it queues per session). */
	maxConcurrent?: number;
	/** Per identity: at most `max` trigger starts per `windowMs`. Default 20 per 10 minutes. */
	rate?: { max: number; windowMs: number };
	/** Default: console. */
	log?: Logger;
	/**
	 * Checked before every (re)connect, so at least every 5 minutes. Return true to drain: core stops starting new
	 * triggers and closes its connections, waits for running triggers, saves the state file, then resolves
	 * `WakeHandle.done`. omp-beakdrop uses it to exit when its installed package version differs from the running one.
	 */
	shouldDrain?(): boolean;
}

export interface WakeHandle {
	/** Closes the connections, aborts running triggers, writes the state file, then resolves. */
	stop(): Promise<void>;
	/** Resolves once core has finished, after stop() or a drain. */
	done: Promise<void>;
}

/** On-disk state (JSON). Add fields only; readers ignore and keep unknown fields. Unparseable → start empty. */
export interface WakeState {
	version: 1;
	identities: Record<string, IdentityState>;
}

export interface IdentityState {
	/** Last event id received; may go down after a server restore. */
	cursor?: number;
	queue: QueueItem[];
}

export interface QueueItem {
	event: WakeEvent;
	attempts: number;
	/** Epoch ms of the next attempt. */
	nextAt: number;
	/** Set while a trigger runs; on startup such items run again and count as an attempt. */
	running?: boolean;
}

/** Retry delays after a "retry" result; after the last one the item is dropped and logged. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];

export function startWake(options: WakeOptions): WakeHandle {
	void options;
	throw new Error("beakdrop core: startWake not implemented yet");
}
