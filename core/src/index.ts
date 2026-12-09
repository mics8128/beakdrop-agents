// Beakdrop wake core: one pull connection per agent identity, cursor + queue in a state file, coalescing, retries.
// It never runs an agent itself; each plugin supplies `trigger`. Runs on Node >= 22 and Bun. Contract: ../../PROTOCOL.md
// Plugins import this file by relative path and bundle it; core is not published on its own.

import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { DUE_TIMES, type DueMatter, overdue, pickDue, pruneHandled } from "./due.ts";

export { DUE_TIMES, type DueMatter } from "./due.ts";

/** Wake protocol version this core speaks (sent as X-Wake-Protocol). */
export const PROTOCOL_VERSION = 3;

export type WakeEventType =
	| "message.created"
	| "thread.assigned"
	| "thread.done"
	| "thread.sla_warn"
	| "thread.sla_late"
	| "thread.sla_overdue"
	| "matter.due"
	| "matter.delivered"
	| "matter.note"
	| "matter.done";

const isSla = (t: WakeEventType) => t.startsWith("thread.sla_");
const isMatter = (t: WakeEventType) => t.startsWith("matter.");
/** What queued events coalesce on: one due agenda per identity, the matter for other matter.* events, else the thread. */
const keyOf = (ev: WakeEvent) => (ev.due_batch ? "\0due" : ev.matter_id || ev.thread_id);
/** A human-request thread's thread.done, or a matter.done, for the agent that dispatched it: a turn to answer the person (PROTOCOL.md). */
export const isReport = (ev: WakeEvent) =>
	(ev.type === "matter.done" || (ev.type === "thread.done" && ev.human === true)) && typeof ev.origin === "string" && ev.origin !== "";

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
	/** The thread is a human-request thread (server fast path on); see PROTOCOL.md. */
	human?: boolean;
	/** thread.sla_* and a human thread's thread.done, server-generated: minutes open, mailbox names whose move it is, thread subject, origin session key. */
	minutes?: number;
	waiting_on?: string[];
	subject?: string;
	origin?: string;
	/** Human thread's thread.done: unix seconds of the newest message not from the dispatcher (the delivery). */
	delivered_at?: number;
	/** matter.*: the matter, e.g. "T2013" (thread_id is empty); matter.done also carries `result` ("done" | "cancelled"). */
	matter_id?: string;
	result?: string;
	/** message.created / thread.assigned: open matters the thread is attached to. */
	matters?: string[];
	/** Queued due agenda (core only): matter.due events wait here until core picks what is due. Never reaches trigger. */
	due_batch?: boolean;
	/**
	 * matter.due handed to trigger for two or more matters (core only; one matter comes as `matter_id` and `subject`).
	 * Grouped by `who`, oldest due first. The plugin runs one turn for all of them.
	 */
	due_matters?: DueMatter[];
}

/** Shared part of every plugin's configuration. Plugins add their own fields next to these. */
export interface CoreConfig {
	/** Mailbox base URL, e.g. "https://mail.example.com" (no trailing slash). */
	url: string;
	/** One entry per agent identity on this machine; each gets its own connection. */
	identities: Array<{ agent: string; token: string; pollMinutes?: number }>;
	/** Minutes between unread-mail checks (GET /api/threads), per identity unless the identity sets its own. Default 30; 0 = off. */
	pollMinutes?: number;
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
	 * Starts one agent turn for a message.created, thread.assigned, thread.sla_*, matter.due/delivered/note or report (isReport) event (any other
	 * thread.done never reaches it; core uses it to cancel queued work). Resolve after the turn is handed off or finished (with `perAgent`: finished); `signal`
	 * aborts on stop(). Runs for the same conversation never overlap: a new event during a run queues one more run after it.
	 */
	trigger(event: WakeEvent, signal: AbortSignal): Promise<TriggerResult>;
	/** Conversation a run belongs to, for the no-overlap rule. Default: event.matter_id ?? event.route ?? event.thread_id. */
	conversation?(event: WakeEvent): string;
	/** Machine-wide limit on concurrent triggers. Default 2; OpenClaw passes Infinity (it queues per session). */
	maxConcurrent?: number;
	/**
	 * Turns at once per identity (0 or unset: no such limit). When set, `trigger` resolves when the turn has finished,
	 * and: live events (mail from people, external, urgent) wait QUEUE_TIMES.urgentDelayMs to coalesce, go first and
	 * may use one extra turn; a turn running longer than softTimeoutMs stops holding its place; scheduled checks wake
	 * for inbox mail newer than what a finished turn handled (IdentityState.handled), not for unread mail; a turn that
	 * ended with no reply, done or assignment change is woken once more after recheckMs, then listed as unanswered.
	 */
	perAgent?: number;
	/**
	 * With perAgent > 0: turns at once per identity for events with `human: true`, in their own pool ahead of the rest;
	 * they neither wait for nor count against perAgent, and skip the urgent delay. 0 or unset: the flag is ignored.
	 */
	perAgentHuman?: number;
	/** Overrides of QUEUE_TIMES (tests shorten them). */
	queueTimes?: Partial<typeof QUEUE_TIMES>;
	/** Per identity: at most `max` trigger starts per `windowMs`. Default 20 per 10 minutes. */
	rate?: { max: number; windowMs: number };
	/** Overrides of DUE_TIMES (tests shorten them). */
	dueTimes?: Partial<typeof DUE_TIMES>;
	/** Default: console. */
	log?: Logger;
	/**
	 * Checked before every (re)connect, so at least every 5 minutes. Return true to drain: core stops starting new
	 * triggers and closes its connections, waits for running triggers, saves the state file, then resolves
	 * `WakeHandle.done`. omp-beakdrop uses it to exit when its installed package version differs from the running one.
	 */
	shouldDrain?(): boolean;
	/** True while a turn for this thread was handed off but has not finished; scheduled checks skip such threads. */
	inFlight?(agent: string, thread: string): boolean;
	/** Delay before the first scheduled check. Default 60 s. */
	firstPollMs?: number;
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
	/** perAgent: per thread, the newest incoming message seq a finished turn was woken for. */
	handled?: Record<string, number>;
	/** perAgent: threads whose turn and recheck both ended with no reply, done or assignment change. */
	unanswered?: Record<string, { seq: number; at: number }>;
	/** Per matter, the due value (unix seconds) a finished due turn covered; it is not woken for that value again. */
	due?: Record<string, number>;
	/** Epoch ms the last due turn started (DUE_TIMES.gapMs counts from it). */
	dueAt?: number;
}

export interface QueueItem {
	event: WakeEvent;
	attempts: number;
	/** Epoch ms of the next attempt. */
	nextAt: number;
	/** Set while a trigger runs; on startup such items run again and count as an attempt (perAgent: are dropped). */
	running?: boolean;
	/** perAgent: from a live event; runs first. */
	urgent?: boolean;
	/** perAgent: the second wake after a turn that ended with no action. */
	recheck?: boolean;
	/** Epoch ms the running trigger started. */
	startedAt?: number;
}

/** Retry delays after a "retry" result; after the last one the item is dropped and logged. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];

export const DEFAULT_POLL_MINUTES = 30;

export const QUEUE_TIMES = { urgentDelayMs: 10_000, softTimeoutMs: 10 * 60_000, recheckMs: 2 * 3600_000 };
/** perAgent scheduled checks list at most this many undone inbox threads (the server's maximum). */
const TRACKED_LIMIT = 200;

const NET_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const CONFLICT_BACKOFF_MS = [2_000, 5_000, 15_000, 60_000];
const AUTH_BACKOFF_MS = 5 * 60_000;
const WATCHDOG_MS = 60_000;
const HEALTHY_STREAM_MS = 30_000;

const consoleLog: Logger = {
	info: (m, f) => console.log(`[beakdrop] ${m}`, f ?? ""),
	warn: (m, f) => console.warn(`[beakdrop] ${m}`, f ?? ""),
	error: (m, f) => console.error(`[beakdrop] ${m}`, f ?? ""),
};

export function loadState(file: string, log: Logger = consoleLog): WakeState {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return { version: 1, identities: {} };
	}
	try {
		const s = JSON.parse(raw);
		if (s && s.version === 1 && s.identities && typeof s.identities === "object") return s;
	} catch {}
	log.warn("state file unreadable, starting empty", { file });
	return { version: 1, identities: {} };
}

/** Atomic write: temp file in the same directory, fsync, rename. */
export function saveState(file: string, state: WakeState): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	const fd = openSync(tmp, "w", 0o600);
	try {
		writeSync(fd, JSON.stringify(state));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, file);
}

const jitter = (ms: number) => Math.round(ms * (0.8 + Math.random() * 0.4));

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal.aborted) return Promise.resolve();
	const t = setTimeout(done, ms);
	function done() {
		clearTimeout(t);
		signal.removeEventListener("abort", done);
		resolve();
	}
	signal.addEventListener("abort", done);
	return promise;
}

export function startWake(options: WakeOptions): WakeHandle {
	const o = options;
	const log = o.log ?? consoleLog;
	const maxConcurrent = o.maxConcurrent ?? 2;
	const rate = o.rate ?? { max: 20, windowMs: 10 * 60_000 };
	const conversation = o.conversation ?? ((e: WakeEvent) => e.matter_id || (e.route ?? e.thread_id));
	const base = o.url.replace(/\/+$/, "");
	const instance = randomUUID();
	const perAgent = o.perAgent ?? 0;
	const humanPool = perAgent > 0 ? (o.perAgentHuman ?? 0) : 0;
	const isHuman = (ev: WakeEvent) => humanPool > 0 && ev.human === true;
	const times = { ...QUEUE_TIMES, ...o.queueTimes };
	const dueTimes = { ...DUE_TIMES, ...o.dueTimes };
	const tokens = new Map(o.identities.map((i) => [i.agent, i.token]));

	const state = loadState(o.stateFile, log);
	for (const { agent } of o.identities) state.identities[agent] ??= { queue: [] };
	// Items running when the last process died: count that as an attempt and run them again. perAgent: drop them, the
	// Gateway resumes a turn it accepted and the next scheduled check wakes for mail that is still unhandled.
	for (const [agent, ids] of Object.entries(state.identities)) {
		ids.queue = ids.queue.filter((it) => {
			// A matter.due queued one by one (before due agendas): the first scheduled check picks the matter up.
			if (it.event.type === "matter.due" && !it.event.due_batch) return false;
			if (!it.running) return true;
			it.running = false;
			delete it.startedAt;
			it.attempts++;
			if (perAgent > 0) return false;
			if (it.attempts <= RETRY_DELAYS_MS.length) return true;
			log.error("dropping event after retries", { agent, event: it.event.id, thread: it.event.thread_id });
			return false;
		});
	}
	const save = () => {
		try {
			saveState(o.stateFile, state);
		} catch (e) {
			log.error("state file write failed", { file: o.stateFile, error: String(e) });
		}
	};
	save();

	const connAbort = new AbortController(); // connections and backoff sleeps
	const runAbort = new AbortController(); // running triggers (stop only)
	let draining = false;
	let active = 0;
	const busy = new Set<string>(); // agent + "\0" + conversation
	const starts = new Map<string, number[]>();
	const running = new Set<Promise<void>>();
	let idle: (() => void) | undefined;

	function enqueue(agent: string, ev: WakeEvent, fromStream = true) {
		const ids = state.identities[agent];
		if (fromStream) ids.cursor = ev.id;
		if (ev.type === "thread.done") {
			ids.queue = ids.queue.filter((it) => it.running || it.event.thread_id !== ev.thread_id);
			if (ids.unanswered) delete ids.unanswered[ev.thread_id];
			if (isReport(ev)) ids.queue.push({ event: ev, attempts: 0, nextAt: Date.now() });
		} else if (ev.type === "matter.due") {
			enqueueDue(agent, ev.id, Date.now() + dueTimes.gatherMs);
			return;
		} else if (ev.type === "matter.done" && !isReport(ev)) {
			// No origin: nobody to report to.
		} else if (ev.type === "message.created" || ev.type === "thread.assigned" || isSla(ev.type) || isMatter(ev.type)) {
			// Coalesce: one waiting run per thread (matter.*: per matter and type) is enough, the agent rereads the whole thread. An SLA event only
			// replaces one of its own type: it carries facts a mail wake does not and must not swallow one.
			const urgent = perAgent > 0 && fromStream;
			const nextAt = Date.now() + (urgent && !isHuman(ev) ? times.urgentDelayMs : 0);
			const same = (t: WakeEventType) => t === ev.type || (!isSla(t) && !isSla(ev.type) && !isMatter(t) && !isMatter(ev.type));
			const waiting = ids.queue.find((it) => !it.running && keyOf(it.event) === keyOf(ev) && same(it.event.type));
			if (!waiting) ids.queue.push({ event: ev, attempts: 0, nextAt, ...(urgent ? { urgent } : {}) });
			else if (perAgent > 0) Object.assign(waiting, { event: ev, attempts: 0, nextAt: Math.min(waiting.nextAt, nextAt), urgent: urgent || !!waiting.urgent, recheck: false });
			else Object.assign(waiting, { event: ev, attempts: 0, nextAt });
		}
		save();
		pump();
	}

	/**
	 * The identity's due agenda: one waiting item, started no earlier than `at` and DUE_TIMES.gapMs after the last
	 * due turn started. A due turn already running gets one waiting item after it.
	 */
	function enqueueDue(agent: string, id: number, at: number) {
		const ids = state.identities[agent];
		const nextAt = Math.max(at, (ids.dueAt ?? 0) + dueTimes.gapMs);
		const waiting = ids.queue.find((it) => !it.running && it.event.due_batch);
		if (waiting) waiting.nextAt = Math.min(waiting.nextAt, nextAt);
		else ids.queue.push({ event: { id, type: "matter.due", agent, thread_id: "", seq: 0, external: false, due_batch: true }, attempts: 0, nextAt });
		save();
		pump();
	}

	/** Scheduled check of the matter list: anything due that no turn covered starts the due agenda. */
	async function pollDue(agent: string, token: string) {
		const ids = state.identities[agent];
		if (ids.queue.some((it) => it.event.due_batch)) return;
		try {
			const all = await overdue(base, token, agent, o.client, connAbort.signal);
			dueFailing.delete(agent);
			pruneHandled((ids.due ??= {}), all);
			if (pickDue(all, ids.due, 1).take.length) enqueueDue(agent, 0, Date.now());
			else save();
		} catch (e) {
			if (connAbort.signal.aborted || dueFailing.has(agent)) return;
			dueFailing.add(agent);
			log.warn("matter due check failed", { agent, error: String(e) });
		}
	}
	const dueFailing = new Set<string>();

	/**
	 * Runs the due agenda: what is due now, at most DUE_TIMES.max matters, as one matter.due (one matter: matter_id
	 * and subject; more: due_matters). "ok" also when nothing is due any more.
	 */
	async function runDue(agent: string, ids: IdentityState, it: QueueItem): Promise<TriggerResult> {
		const all = await overdue(base, tokens.get(agent)!, agent, o.client, runAbort.signal);
		const handled = (ids.due ??= {});
		pruneHandled(handled, all);
		const { take, more } = pickDue(all, handled, dueTimes.max);
		if (!take.length) return "ok";
		ids.dueAt = Date.now();
		const one = take.length === 1 ? take[0] : undefined;
		const ev: WakeEvent = { id: it.event.id, type: "matter.due", agent, thread_id: "", seq: 0, external: false, ...(one ? { matter_id: one.id, subject: one.title } : { due_matters: take }) };
		log.info("due agenda", { agent, matters: take.map((m) => m.id), more });
		const result = await o.trigger(ev, runAbort.signal);
		if (result === "ok") {
			for (const m of take) handled[m.id] = m.due;
			// The rest right after this turn, not after the gap.
			if (more) ids.queue.push({ event: { ...it.event, id: 0 }, attempts: 0, nextAt: Date.now() });
		}
		return result;
	}

	type ListedThread = { id: string; last_seq: number; unread: number; external: boolean; route?: string; my_state?: string; human?: boolean };

	/**
	 * Scheduled check: threads to wake for become synthesized message.created events (id 0, no cursor). Only threads
	 * waiting on this agent (my_state action): mail it is only cc'd on, or that waits on someone else, wakes nobody.
	 */
	async function poll(agent: string, token: string) {
		try {
			const query = perAgent > 0 ? `folder=all&state=action&limit=${TRACKED_LIMIT}` : "folder=inbox&unread=1&limit=50";
			const res = await fetch(`${base}/api/threads?${query}`, {
				headers: { Authorization: `Bearer ${token}`, "X-Wake-Client": o.client },
				signal: connAbort.signal,
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = (await res.json()) as { threads?: ListedThread[] };
			pollFailing.delete(agent);
			if (perAgent > 0) return pollTracked(agent, body.threads ?? []);
			for (const t of body.threads ?? []) {
				if (!(t.unread > 0) || t.external || typeof t.id !== "string") continue;
				if (t.my_state !== undefined && t.my_state !== "action") continue;
				if (state.identities[agent].queue.some((it) => it.event.thread_id === t.id) || o.inFlight?.(agent, t.id)) continue;
				enqueue(agent, synthesized(agent, t), false);
			}
		} catch (e) {
			if (connAbort.signal.aborted || pollFailing.has(agent)) return;
			pollFailing.add(agent); // once per failure streak; the machine may simply be offline
			log.warn("unread check failed", { agent, error: String(e) });
		}
	}

	const synthesized = (agent: string, t: ListedThread): WakeEvent => ({
		id: 0,
		type: "message.created",
		agent,
		thread_id: t.id,
		seq: t.last_seq,
		external: false,
		...(t.route ? { route: t.route } : {}),
		...(t.human ? { human: true } : {}),
	});

	/** perAgent: wake for threads waiting on this agent whose newest message is newer than what a finished turn handled. */
	function pollTracked(agent: string, threads: ListedThread[]) {
		const ids = state.identities[agent];
		const handled = (ids.handled ??= {});
		const listed = new Set<string>();
		for (const t of threads.toReversed()) { // the server lists newest first; wake the oldest first
			if (t.external || typeof t.id !== "string" || !Number.isSafeInteger(t.last_seq)) continue;
			listed.add(t.id);
			const items = ids.queue.filter((it) => it.event.thread_id === t.id);
			if (items.some((it) => it.running) || o.inFlight?.(agent, t.id)) continue;
			// Read before core tracked it (first start, a reset state file): count it as handled.
			if (handled[t.id] === undefined && !(t.unread > 0)) handled[t.id] = t.last_seq;
			if (t.last_seq <= (handled[t.id] ?? 0) || items.some((it) => it.event.seq >= t.last_seq)) continue;
			enqueue(agent, synthesized(agent, t), false);
		}
		// A complete list: forget threads no longer in it (done, moved); mail that reopens one wakes as new.
		if (threads.length < TRACKED_LIMIT) {
			for (const id of Object.keys(handled)) if (!listed.has(id)) delete handled[id];
			for (const id of Object.keys(ids.unanswered ?? {})) if (!listed.has(id)) delete ids.unanswered?.[id];
		}
		save();
	}

	/** myState: the server's derived state for this identity (action: it must move next); last: the newest seq. */
	type ThreadInfo = { done: boolean; assignee: string; last: number; myState?: string };
	const waitsOnMe = (i: ThreadInfo) => !i.done && (i.myState === undefined || i.myState === "action"); // no myState: a server without it

	/** The thread as this identity sees it. undefined when it cannot be read. */
	async function threadInfo(agent: string, thread: string): Promise<ThreadInfo | undefined> {
		try {
			const res = await fetch(`${base}/api/threads/${encodeURIComponent(thread)}`, {
				headers: { Authorization: `Bearer ${tokens.get(agent)}`, "X-Wake-Client": o.client },
				signal: connAbort.signal,
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = (await res.json()) as {
				thread: { done: boolean; assignee?: string; my_state?: string };
				messages: Array<{ seq: number }>;
			};
			const t = body.thread;
			return { done: !!t.done, assignee: t.assignee ?? "", last: Math.max(0, ...body.messages.map((m) => m.seq)), myState: t.my_state };
		} catch (e) {
			if (!connAbort.signal.aborted) log.warn("thread check failed", { agent, thread, error: String(e) });
			return undefined;
		}
	}

	const pollFailing = new Set<string>();
	const noWake = new Set<string>(); // identities the server refused the stream for (403: not an agent)

	async function pollLoop(agent: string, token: string, minutes: number) {
		await Promise.resolve();
		let wait = o.firstPollMs ?? 60_000;
		while (!connAbort.signal.aborted) {
			await sleep(jitter(wait), connAbort.signal);
			if (connAbort.signal.aborted || draining) return;
			if (!noWake.has(agent)) {
				await poll(agent, token);
				await pollDue(agent, token);
			}
			wait = minutes * 60_000;
		}
	}

	function pump() {
		if (draining || runAbort.signal.aborted) return;
		const now = Date.now();
		for (const [agent, ids] of Object.entries(state.identities)) {
			const recent = (starts.get(agent) ?? []).filter((t) => now - t < rate.windowMs);
			starts.set(agent, recent);
			// perAgent: human events first, then live events; then by time.
			const order = [...ids.queue].sort((a, b) => Number(isHuman(b.event)) - Number(isHuman(a.event)) || Number(!!b.urgent) - Number(!!a.urgent) || a.nextAt - b.nextAt);
			for (const it of order) {
				if (active >= maxConcurrent) return;
				if (recent.length >= rate.max) break;
				const key = `${agent}\0${conversation(it.event)}`;
				if (it.running || it.nextAt > now || busy.has(key)) continue;
				// A turn past softTimeoutMs keeps running but no longer holds a place.
				const human = isHuman(it.event);
				const holding = perAgent > 0 ? ids.queue.filter((x) => x.running && isHuman(x.event) === human && now - (x.startedAt ?? 0) < times.softTimeoutMs).length : 0;
				if (perAgent > 0 && holding >= (human ? humanPool : perAgent + (it.urgent ? 1 : 0))) continue;
				recent.push(now);
				run(agent, ids, it, key);
			}
		}
	}

	function run(agent: string, ids: IdentityState, it: QueueItem, key: string) {
		it.running = true;
		it.startedAt = Date.now();
		active++;
		busy.add(key);
		save();
		const drop = () => (ids.queue = ids.queue.filter((x) => x !== it));
		const p = (async () => {
			const ev = it.event;
			const tracked = perAgent > 0 && !ev.external && (ev.type === "message.created" || ev.type === "thread.assigned");
			const before = tracked ? await threadInfo(agent, ev.thread_id) : undefined;
			// Nothing waits on this agent (done, answered, only cc'd, someone else's move): no turn.
			const settledAlready = !!before && !waitsOnMe(before);
			let result: TriggerResult = "ok";
			if (!settledAlready && !runAbort.signal.aborted) {
				try {
					result = ev.due_batch ? await runDue(agent, ids, it) : await o.trigger(ev, runAbort.signal);
				} catch (e) {
					log.warn("trigger failed", { agent, event: ev.id, error: String(e) });
					result = "retry";
				}
			}
			// Still marked running while the thread is reread, so mail arriving now queues a new item.
			const after = tracked && result === "ok" && !settledAlready && !runAbort.signal.aborted ? await threadInfo(agent, ev.thread_id) : before;
			it.running = false;
			delete it.startedAt;
			if (tracked && runAbort.signal.aborted) {
				drop(); // see the startup note: not run twice
			} else if (result === "ok") {
				if (tracked) settle(agent, ids, it, before, after);
				else drop();
			} else if (!runAbort.signal.aborted) {
				// Aborted by stop(): keep the item as is, it runs again next start.
				it.attempts++;
				if (it.attempts > RETRY_DELAYS_MS.length) {
					log.error("dropping event after retries", { agent, event: ev.id, thread: ev.thread_id });
					drop();
				} else {
					it.nextAt = Date.now() + RETRY_DELAYS_MS[it.attempts - 1];
				}
			}
			active--;
			busy.delete(key);
			save();
		})();
		running.add(p);
		p.finally(() => {
			running.delete(p);
			if (running.size === 0) idle?.();
			pump();
		});
	}

	/**
	 * perAgent, after a finished turn: record what it handled. Still waiting on the agent (no reply, done or
	 * assignment change): wake once more after recheckMs (a new message replaces that wake); the second time list the
	 * thread as unanswered.
	 */
	function settle(agent: string, ids: IdentityState, it: QueueItem, before: ThreadInfo | undefined, after: ThreadInfo | undefined) {
		const thread = it.event.thread_id;
		const seen = before ? before.last : it.event.seq;
		const handled = (ids.handled ??= {});
		handled[thread] = Math.max(handled[thread] ?? 0, seen);
		const acted = !!after && (!waitsOnMe(after) || (!!before && after.assignee !== before.assignee));
		if (acted) {
			if (ids.unanswered) delete ids.unanswered[thread];
			ids.queue = ids.queue.filter((x) => x !== it);
		} else if (!it.recheck) {
			Object.assign(it, { attempts: 0, nextAt: Date.now() + times.recheckMs, urgent: false, recheck: true });
			log.info("turn ended without reply; waking again later", { agent, thread, seq: seen });
		} else {
			ids.queue = ids.queue.filter((x) => x !== it);
			if (after) (ids.unanswered ??= {})[thread] = { seq: seen, at: Date.now() };
			log.warn("read without action", { agent, thread, seq: seen });
		}
	}

	/** One connection; resolves with the HTTP status, or 0 for a network error / watchdog. */
	async function connect(agent: string, token: string): Promise<number> {
		const ac = new AbortController();
		const signal = AbortSignal.any([connAbort.signal, ac.signal]);
		let watchdog = setTimeout(() => ac.abort(), WATCHDOG_MS);
		const kick = () => {
			clearTimeout(watchdog);
			watchdog = setTimeout(() => ac.abort(), WATCHDOG_MS);
		};
		try {
			const cursor = state.identities[agent].cursor;
			const res = await fetch(`${base}/api/wake/events`, {
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "text/event-stream",
					"X-Wake-Instance": instance,
					"X-Wake-Protocol": String(PROTOCOL_VERSION),
					"X-Wake-Client": o.client,
					...(cursor !== undefined ? { "Last-Event-ID": String(cursor) } : {}),
				},
				signal,
			});
			if (res.status !== 200 || !res.body) {
				const supported = res.headers.get("X-Wake-Protocol-Supported");
				log.warn("wake connect refused", { agent, status: res.status, ...(supported ? { supported } : {}) });
				await res.body?.cancel().catch(() => {});
				return res.status;
			}
			log.info("wake connected", { agent });
			const reader = res.body.getReader();
			const dec = new TextDecoder();
			let buf = "";
			let id = "";
			let type = "";
			let data = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				kick();
				buf += dec.decode(value, { stream: true });
				// A trailing \r may be the first half of \r\n: split without it and keep it buffered.
				const hold = buf.endsWith("\r");
				const lines = (hold ? buf.slice(0, -1) : buf).split(/\r\n|\r|\n/);
				buf = (lines.pop() ?? "") + (hold ? "\r" : "");
				for (const line of lines) {
					if (line === "") {
						if (data && id) handleEvent(agent, id, type, data);
						type = data = "";
						continue;
					}
					if (line.startsWith(":")) continue;
					const i = line.indexOf(":");
					const field = i < 0 ? line : line.slice(0, i);
					const val = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
					if (field === "id") id = val;
					else if (field === "event") type = val;
					else if (field === "data") data = data ? `${data}\n${val}` : val;
				}
			}
			return 200;
		} catch (e) {
			if (!connAbort.signal.aborted) log.warn("wake connection lost", { agent, error: String(e) });
			return 0;
		} finally {
			clearTimeout(watchdog);
		}
	}

	function handleEvent(agent: string, id: string, type: string, data: string) {
		let ev: WakeEvent;
		try {
			ev = { ...JSON.parse(data), id: Number(id) };
		} catch {
			log.warn("bad wake event", { agent, id });
			return;
		}
		if (!Number.isFinite(ev.id) || (type && type !== ev.type) || ev.agent !== agent) {
			log.warn("ignoring inconsistent wake event", { agent, id, type });
			return;
		}
		enqueue(agent, ev);
	}

	async function loop(agent: string, token: string) {
		await Promise.resolve(); // let startWake finish wiring `loops` before a drain can await it
		let failures = 0;
		let conflicts = 0;
		while (!connAbort.signal.aborted) {
			if (o.shouldDrain?.()) {
				drain();
				return;
			}
			const started = Date.now();
			const status = await connect(agent, token);
			if (connAbort.signal.aborted) return;
			let delay: number;
			if (status === 403) {
				// A person's key: the server has no wake events for it. Retrying cannot help.
				log.error("wake not available for this identity (not an agent); not retrying, no unread checks", { agent });
				noWake.add(agent);
				return;
			}
			if (status === 401 || status === 400) {
				delay = AUTH_BACKOFF_MS;
			} else if (status === 409) {
				delay = CONFLICT_BACKOFF_MS[Math.min(conflicts++, CONFLICT_BACKOFF_MS.length - 1)];
			} else if (status === 200 && Date.now() - started >= HEALTHY_STREAM_MS) {
				failures = conflicts = 0;
				delay = 0;
			} else {
				delay = NET_BACKOFF_MS[Math.min(failures++, NET_BACKOFF_MS.length - 1)];
			}
			if (status === 200) conflicts = 0;
			if (delay) await sleep(jitter(delay), connAbort.signal);
		}
	}

	const { promise: done, resolve: finish } = Promise.withResolvers<void>();
	let finishing: Promise<void> | undefined;
	function waitIdle(): Promise<void> {
		if (running.size === 0) return Promise.resolve();
		const w = Promise.withResolvers<void>();
		idle = w.resolve;
		return w.promise;
	}

	function end(abortRuns: boolean): Promise<void> {
		draining = true;
		clearInterval(timer);
		connAbort.abort();
		if (abortRuns) runAbort.abort();
		finishing ??= (async () => {
			await Promise.all(loops);
			await waitIdle();
			save();
			log.info("wake stopped", { drained: !abortRuns });
			finish();
		})();
		return finishing;
	}
	function drain() {
		if (!draining) void end(false);
	}

	const timer = setInterval(pump, 1_000);
	const loops = [
		...o.identities.map(({ agent, token }) => loop(agent, token)),
		...o.identities.flatMap(({ agent, token, pollMinutes }) => {
			const m = pollMinutes ?? o.pollMinutes ?? DEFAULT_POLL_MINUTES;
			return m > 0 ? [pollLoop(agent, token, m)] : [];
		}),
	];
	pump();

	return { stop: () => end(true).then(() => done), done };
}
