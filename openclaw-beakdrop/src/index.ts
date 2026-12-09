// openclaw-beakdrop: an OpenClaw Gateway service that pulls Beakdrop wake events and starts an agent turn through
// enqueueSessionEvent: in the session the thread's route names (the conversation that sent or read it), else in
// session "msg:<thread_id>". Each mailbox identity wakes its own OpenClaw agent (agentId, default: the identity name).
// A before_tool_call hook attaches the calling session as the route to mailbox send/read (MCP params, or
// BEAKDROP_ROUTE for the msg CLI run through exec); a before_prompt_build hook appends the Mailbox rules
// (prompts/rules.md) to those agents' system prompt. External mail never triggers a turn (v1). Besides live events,
// core checks each mailbox for unread mail every pollMinutes and wakes the agent for what it finds. With perAgent,
// core runs one mail turn per mailbox at a time (live events first, one extra place for them) and waits for it to
// finish; scheduled checks then wake for mail newer than the last finished turn handled (see core startWake).
// Matters (事): six matter_* tools for the served agents (REST with that agent's token), matter.* wake events in
// session "matter:<T>" (a thread attached to exactly one matter wakes there too), and in such a session the msg CLI /
// MCP send carry the matter, a message-tool send records an ASK, and a person's message is recorded as said.
import { join } from "node:path";
import { type Logger, type TriggerResult, type WakeEvent, type WakeHandle, isReport, startWake } from "../../core/src/index.ts";
import { duePrompt } from "../../core/src/due.ts";
import { watchDirectory } from "../../core/src/directory.ts";
import { MATTER_GUIDANCE, MATTER_ID, MATTER_TOOLS, matterCard, runMatterTool } from "../../core/src/matter.ts";
import { RULES, WAKE } from "./prompts.gen.ts";

/** Kept equal to package.json "version" (checked by the tests); sent as X-Wake-Client. */
export const VERSION = "0.12.0";
const ID = "openclaw-beakdrop";

/** Where OpenClaw sends a session event's reply (a channel route target). */
export interface DeliveryContext {
	channel: string;
	to: string;
	accountId?: string;
	threadId?: string;
}
// The few OpenClaw plugin API shapes this plugin uses (OpenClaw 2026.11.10).
interface Receipt {
	accepted: Promise<{ ok: boolean; error?: unknown }>;
	settled: Promise<{ status?: string; error?: unknown }>; // status: completed | failed | cancelled
}
export interface EnqueueApi {
	runtime: {
		system: {
			enqueueSessionEvent(
				text: string,
				opts: { agentId: string; sessionKey: string; createIfMissing?: true; contextKey?: string; deliveryContext?: DeliveryContext },
			): Receipt;
		};
	};
}
interface SessionEntries {
	listSessionEntriesAsync(opts: { agentId: string }): Promise<Array<{ sessionKey: string; entry: { delivery?: { kind?: string } } }>>;
}
export interface MatterTool {
	name: string;
	description: string;
	parameters: object;
	execute(id: string, params: Record<string, unknown>): Promise<{ content: Array<{ type: "text"; text: string }> }>;
}
interface PluginLogger {
	info(msg: string): void;
	warn(msg: string): void;
	error(msg: string): void;
}
export interface ToolCallEvent {
	toolName: string;
	params: Record<string, unknown>;
}
/** after_tool_call: the call with its outcome (either may be missing). */
export interface ToolResultEvent extends ToolCallEvent {
	result?: unknown;
	error?: string;
}
export interface ToolCtx {
	agentId?: string;
	sessionKey?: string;
	/** Run origin as OpenClaw reports it: "user" for a message, else "cron", "heartbeat", "event", "manual", ... */
	trigger?: string;
	runId?: string;
}
export interface MessageEvent {
	content?: string;
	/** Sender as the channel names it; `metadata.senderName` is the display name when the channel has one. */
	from?: string;
	metadata?: { senderName?: unknown };
}
interface PluginApi extends EnqueueApi {
	runtime: EnqueueApi["runtime"] & { agent?: { session?: SessionEntries } };
	registrationMode?: string;
	pluginConfig?: unknown;
	logger: PluginLogger;
	on(hook: "before_tool_call", handler: (event: ToolCallEvent, ctx: ToolCtx) => { params: Record<string, unknown> } | undefined): void;
	on(hook: "after_tool_call", handler: (event: ToolResultEvent, ctx: ToolCtx) => void): void;
	on(hook: "message_received", handler: (event: MessageEvent, ctx: ToolCtx & { channelId?: string }) => void): void;
	registerTool(factory: (ctx: ToolCtx) => MatterTool[] | null, opts: { names: string[]; promptGuidance: string }): void;
	on(hook: "before_prompt_build", handler: (event: unknown, ctx: ToolCtx) => { appendSystemContext: string } | undefined): void;
	registerService(service: {
		id: string;
		apiVersion: 2;
		start(ctx: { stateDir: string; logger?: PluginLogger }): Promise<void>;
		stop(): Promise<void>;
	}): void;
}

interface Config {
	url: string;
	/** agent: the mailbox identity; agentId: the OpenClaw agent it wakes (default: agent). */
	identities: Array<{ agent: string; token: string; agentId?: string; pollMinutes?: number }>;
	/** Minutes between unread-mail checks; an identity's own value wins. Default 30, 0 = off. */
	pollMinutes?: number;
	/** Mail turns at once per mailbox; 0 or unset: no limit (every thread runs at once). */
	perAgent?: number;
	/** With perAgent: human-request turns at once per mailbox, in their own pool; 0 or unset: no separate pool. */
	perAgentHuman?: number;
	/** Markdown file with the people table and group members (找誰.md); matter waits must name someone in it or an internal mailbox. */
	directoryFile?: string;
	/** Mailbox identity (one of identities) that owns directoryFile: this Gateway checks it every minute and opens a matter for it while it fails. */
	directoryOwner?: string;
}

/** Key of a thread with a turn handed to OpenClaw that has not settled yet; scheduled checks skip these. */
export const inFlightKey = (agent: string, thread: string) => `${agent}\0${thread}`;

const SLA_KEYS = { "thread.sla_warn": "sla_warn", "thread.sla_late": "sla_late", "thread.sla_overdue": "sla_overdue" } as const;
const MATTER_KEYS = { "matter.due": "matter_due", "matter.delivered": "matter_delivered", "matter.note": "matter_note" } as const;
const isMatterEvent = (ev: WakeEvent) => ev.type.startsWith("matter.");
const MAILBOX_NAME = /^[A-Za-z0-9._@-]{1,64}$/;
/** Server fields go into a prompt as data: control characters (newlines included) become spaces, length is capped. */
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

/** A person's conversation key, agent:<id>:<channel>[:<account>]:<direct|group|channel>:<peer>[:topic:<n>], split. */
export function chatOf(origin: string): { kind: string; peer: string; delivery: DeliveryContext } | undefined {
	const seg = origin.split(":");
	const i = seg.findIndex((s, n) => n >= 3 && (s === "direct" || s === "group" || s === "channel") && n + 1 < seg.length);
	if (i < 0) return undefined;
	const topic = seg[i + 2] === "topic" ? seg[i + 3] : undefined;
	return {
		kind: seg[i],
		peer: seg[i + 1].toLowerCase(),
		delivery: { channel: seg[2], to: seg[i + 1], ...(i === 4 ? { accountId: seg[3] } : {}), ...(topic ? { threadId: topic } : {}) },
	};
}

/** Channel and target of a session key like agent:<id>:<channel>[:<account>]:<direct|group|channel>:<target>. */
function whereOf(origin: string): string {
	const seg = origin.split(":");
	const i = seg.findIndex((s, n) => n >= 3 && (s === "direct" || s === "group" || s === "channel") && n + 1 < seg.length);
	return i < 0 ? `session ${origin}` : `channel ${seg[2]}, ${seg[i]} chat, target ${seg.slice(i + 1).join(":")}`;
}

/** Fixed wording (prompts/wake.md); only ids and numbers are filled in. OpenClaw is never woken for external mail. */
export function prompt(ev: WakeEvent, withMatters = true): string {
	const sla = SLA_KEYS[ev.type as keyof typeof SLA_KEYS] ?? MATTER_KEYS[ev.type as keyof typeof MATTER_KEYS] ?? (isReport(ev) ? (ev.type === "matter.done" ? "matter_report" : "report") : undefined);
	if (sla) {
		const origin = typeof ev.origin === "string" && ROUTE.test(ev.origin) ? whereOf(ev.origin) : WAKE.origin_unknown;
		const waiting = (Array.isArray(ev.waiting_on) ? ev.waiting_on : []).filter((n) => typeof n === "string" && MAILBOX_NAME.test(n)).slice(0, 10);
		const vars: Record<string, string> = {
			thread_id: ev.thread_id,
			matter_id: clean(ev.matter_id, 12),
			result: clean(ev.result, 20),
			subject: clean(ev.subject, 120).replaceAll('"', "'"),
			minutes: Number.isSafeInteger(ev.minutes) ? String(ev.minutes) : "?",
			waiting_on: waiting.join(", ") || "unknown",
			origin,
		};
		// One pass: a value containing "{x}" or "$&" is never expanded again.
		return WAKE[sla].replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
	}
	const what = ev.type === "thread.assigned" ? WAKE.assigned : WAKE.new;
	const mail = WAKE.template
		.replace("{thread_id}", ev.thread_id)
		.replace("{what}", what)
		.replace("{seq}", String(ev.seq))
		.replace("{external}", "");
	const matters = attachedMatters(ev);
	return withMatters && matters.length ? `${mail}\n${WAKE.matters_attached.replace("{matters}", matters.join(", "))}` : mail;
}

/** The open matters a mail event's thread is attached to (valid T numbers only). */
const attachedMatters = (ev: WakeEvent) => (Array.isArray(ev.matters) ? ev.matters.filter((m) => typeof m === "string" && MATTER_ID.test(m)).slice(0, 20) : []);

/** before_prompt_build: the Mailbox rules go into the system prompt of the agents this plugin serves, nowhere else. */
export function rulesFor(ctx: ToolCtx, agents: ReadonlySet<string>): { appendSystemContext: string } | undefined {
	return ctx.agentId && agents.has(ctx.agentId) ? { appendSystemContext: RULES } : undefined;
}

const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ROUTE = /^[A-Za-z0-9:._-]{1,256}$/; // PROTOCOL.md, Routes
const PREFIX = "openclaw:";

/** How long a session counts as handling a human request after its turn was queued (BEAKDROP_PRIORITY). */
const HUMAN_MS = 30 * 60_000;

/**
 * The route for a session of an agent, or undefined when the key does not fit the route format or is another agent's.
 * The main session and channel chats are never routes: main is where people talk to the agent, so mail turns there
 * make them wait; channel chats refuse plugin session events ("Session event origin is missing"). Their mail wakes
 * msg:<thread> instead, also for routes stored before this rule.
 */
export function routeFor(agentId: string, sessionKey: string): string | undefined {
	const route = PREFIX + sessionKey;
	if (!ROUTE.test(route) || !sessionKey.startsWith(`agent:${agentId}:`) || sessionKey === `agent:${agentId}:main`) return undefined;
	// shortcut: channel chats are recognised by a direct/group/channel key segment; revisit if OpenClaw names them otherwise.
	return sessionKey.split(":").some((s) => s === "direct" || s === "group" || s === "channel") ? undefined : route;
}

/** The session key in a route of ours for this agent; undefined for anything else (treated as no route). */
export function routeSessionKey(route: string | undefined, agentId: string): string | undefined {
	if (!route?.startsWith(PREFIX)) return undefined;
	const key = route.slice(PREFIX.length);
	return routeFor(agentId, key) === route && key.length > `agent:${agentId}:`.length ? key : undefined;
}

// enqueueSessionEvent's refusals for a routed session that can never take a turn again: it does not exist (no
// createIfMissing), or it is an isolated cron run that has ended.
const GONE = /origin is missing|cron run has ended/i;

/**
 * `wait`: resolve when the turn has finished ("retry" if it failed) or `signal` aborts, instead of once accepted.
 * `answered`: when each person's conversation (chatOf peer) last got an answer from the agent (noteAnswer).
 */
export function makeTrigger(api: EnqueueApi, log: Logger, agentIdOf: (agent: string) => string = (a) => a, inFlight = new Set<string>(), wait = false, humanUntil = new Map<string, number>(), answered = new Map<string, number>(), cardOf: (agent: string, matter: string) => Promise<string | undefined> = async () => undefined) {
	return async (ev: WakeEvent, signal?: AbortSignal): Promise<TriggerResult> => {
		if (ev.external) {
			log.info("external mail, not waking (left unread for a person)", { agent: ev.agent, thread: ev.thread_id });
			return "ok";
		}
		const matter = isMatterEvent(ev);
		// matter.due for several matters (core's due agenda): one turn in a new matter:due-<ms> session of its own.
		const batch = ev.type === "matter.due" && Array.isArray(ev.due_matters) && ev.due_matters.length > 1 ? ev.due_matters : undefined;
		// The thread, or for matter.* the matter, names the event in logs and in-flight keys.
		const subject = batch ? `due-${Date.now()}` : matter ? (ev.matter_id ?? "") : ev.thread_id;
		const head = batch ? duePrompt(batch, WAKE) : undefined;
		// Session keys are built only from a plain id or a validated route; anything else never reaches OpenClaw.
		if (batch ? !head : matter ? !MATTER_ID.test(subject) : !THREAD_ID.test(ev.thread_id) || !Number.isSafeInteger(ev.seq)) {
			log.error("dropping event with unexpected thread id, matter id or seq", { agent: ev.agent, event: ev.id });
			return "ok";
		}
		if (ev.type === "matter.done" && !isReport(ev)) return "ok";
		const agentId = agentIdOf(ev.agent);
		// matter.*: a fixed line plus the matter's card (the line alone when the card cannot be read); a due agenda:
		// its lines plus every card.
		let text: string;
		if (batch) {
			const cards = await Promise.all(batch.map((m) => cardOf(ev.agent, m.id)));
			text = [head, ...batch.map((m, i) => cards[i] ?? m.id)].join("\n\n");
		} else {
			const card = matter ? await cardOf(ev.agent, subject) : undefined;
			text = prompt(ev) + (card ? `\n${card}` : "");
		}
		const enqueue = async (sessionKey: string, routed: boolean, delivery?: DeliveryContext, body = text): Promise<TriggerResult | "missing"> => {
			if (ev.human === true) humanUntil.set(sessionKey, Date.now() + HUMAN_MS);
			try {
				const r = api.runtime.system.enqueueSessionEvent(body, {
					agentId,
					sessionKey,
					...(routed ? {} : { createIfMissing: true as const }),
					...(isReport(ev) ? { contextKey: `beakdrop:report:${subject}` } : {}),
					...(delivery ? { deliveryContext: delivery } : {}),
				});
				const accepted = await r.accepted;
				if (!accepted?.ok) {
					if (routed && GONE.test(String(accepted?.error))) return "missing";
					log.warn("turn not accepted", { agent: ev.agent, agentId, thread: subject, error: String(accepted?.error) });
					return "retry";
				}
				// fast-path-report counts these lines (autoReported): one per report turn OpenClaw took.
				if (isReport(ev)) log.info("report: turn enqueued", { agent: ev.agent, thread: subject, sessionKey });
				const key = inFlightKey(ev.agent, subject);
				inFlight.add(key);
				const settled = r.settled.finally(() => inFlight.delete(key));
				if (wait) {
					const { promise: aborted, resolve } = Promise.withResolvers<undefined>();
					if (signal?.aborted) resolve(undefined);
					else signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					const s = await Promise.race([settled.catch(() => ({ status: "failed" })), aborted]);
					if (s?.status !== "failed") return "ok";
					log.warn("turn failed", { agent: ev.agent, thread: subject });
					return "retry";
				}
				// Done once accepted: the Gateway resumes an interrupted turn itself after a restart, so waiting for
				// settled and retrying would run the event twice.
				// A failed turn leaves the mail unread, so the next scheduled check wakes the agent again.
				settled.then(
					(s) => s?.status === "failed" && log.warn("turn failed", { agent: ev.agent, thread: subject }),
					() => {},
				);
				return "ok";
			} catch (e) {
				if (routed && GONE.test(String(e))) return "missing";
				log.warn("enqueue failed", { agent: ev.agent, agentId, thread: subject, error: String(e) });
				return "retry";
			}
		};
		if (isReport(ev)) {
			// The person's conversation (FAST-PATH-DESIGN): the origin session, or main for a private chat kept there
			// (dmScope main, e.g. voice). Main itself is a conversation too: its turn answers on main's own last route.
			const origin = ev.origin as string;
			const main = `agent:${agentId}:main`;
			const chat = ROUTE.test(origin) && origin.startsWith(`agent:${agentId}:`) ? chatOf(origin) : undefined;
			if (!chat && origin !== main) {
				log.info("report: origin is not a conversation of this agent", { agent: ev.agent, agentId, thread: subject, origin: clean(origin, 256) });
				return "ok";
			}
			const delivered = (ev.delivered_at ?? 0) * 1000;
			if (chat && delivered > 0 && (answered.get(chat.peer) ?? 0) >= delivered) {
				log.info("report: already answered in the conversation", { agent: ev.agent, thread: subject });
				return "ok";
			}
			for (const key of chat?.kind === "direct" ? [origin, main] : [origin]) {
				const r = await enqueue(key, true, chat?.delivery);
				if (r !== "missing") return r;
			}
			log.warn("report: conversation not found", { agent: ev.agent, thread: subject });
			return "ok";
		}
		if (matter) return (await enqueue(`matter:${subject}`, false)) as TriggerResult;
		const routed = routeSessionKey(ev.route, agentId);
		const attached = attachedMatters(ev);
		// A thread attached to exactly one matter, with no conversation to return to, wakes that matter's session.
		if (!routed && !ev.route && attached.length === 1) {
			const r = await enqueue(`matter:${attached[0]}`, false, undefined, prompt(ev, false));
			return r as TriggerResult;
		}
		if (routed) {
			const r = await enqueue(routed, true);
			if (r !== "missing") return r;
			log.info("routed session not found; waking msg:<thread>", { agent: ev.agent, thread: ev.thread_id });
		}
		return (await enqueue(`msg:${ev.thread_id}`, false)) as TriggerResult;
	};
}

// shortcut: the mailbox MCP server is named "msg" in every config we deploy; make it configurable if one differs.
const MAILBOX_TOOL = /^msg__(send|read)$/;
const DISPATCHED = /^mcp:msg:msg__(send|read)$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Fast path phase 0 (ollie-design FAST-PATH-DESIGN): mail sent from a person's conversation is "human", the rest
 * "normal". A person's conversation is the main session (private chats) or a channel chat, except LINE OpenChat rooms
 * (group ids starting with m): those are public, and their agents are not ours anyway. A run not started by a message
 * (trigger cron, heartbeat, event, ...: a schedule running in main) is normal; no trigger reported falls back to the key.
 */
export function classFor(agentId: string, sessionKey: string, trigger?: string): "human" | "normal" {
	if (trigger && trigger !== "user") return "normal";
	if (sessionKey === `agent:${agentId}:main`) return "human";
	const seg = sessionKey.split(":");
	const openChat = seg.some((s) => s.startsWith("line")) && seg.some((s, i) => s === "group" && seg[i + 1]?.startsWith("m"));
	return !openChat && seg.some((s) => s === "direct" || s === "group" || s === "channel") ? "human" : "normal";
}

/** The matter of a session key agent:<id>:matter:<T>, else undefined. OpenClaw stores the key lowercase (matter:t2001). */
export function matterOf(agentId: string, sessionKey: string): string | undefined {
	const t = sessionKey.startsWith(`agent:${agentId}:matter:`) ? sessionKey.slice(`agent:${agentId}:matter:`.length).toUpperCase() : "";
	return MATTER_ID.test(t) ? t : undefined;
}

type Tag = { route?: string; class?: "human" | "normal"; origin?: string; matter?: string };

/** Mailbox arguments with the model's route, class and origin replaced by this session's (or removed when it has none). */
function routed(args: Record<string, unknown>, tag: Tag, send: boolean): Record<string, unknown> {
	const { route: _r, route_replace: _rr, class: _c, origin: _o, ...rest } = args;
	return { ...rest, ...(tag.route ? { route: tag.route } : {}), ...(send && tag.class ? { class: tag.class } : {}), ...(send && tag.origin ? { origin: tag.origin } : {}), ...(send && tag.matter ? { matter: tag.matter } : {}) };
}

/**
 * before_tool_call: attaches the calling session as the route to mailbox send and read, so replies wake the
 * conversation that sent the mail. MCP calls (direct or through dispatch_action) get a `route` argument; an exec of
 * the msg CLI gets BEAKDROP_ROUTE in its environment. Sends also get the session's class and origin (BEAKDROP_CLASS,
 * BEAKDROP_ORIGIN for the CLI). Whatever the model put there itself is replaced. Only for the agents this plugin
 * serves; other calls are left alone.
 */
export function withRoute(event: ToolCallEvent, ctx: ToolCtx, agents: ReadonlySet<string>, humanUntil: Map<string, number> = new Map()): { params: Record<string, unknown> } | undefined {
	if (!ctx.agentId || !agents.has(ctx.agentId)) return undefined;
	const key = ctx.sessionKey;
	const tag: Tag = key
		? { route: routeFor(ctx.agentId, key), class: classFor(ctx.agentId, key, ctx.trigger), origin: ROUTE.test(key) ? key : undefined, matter: matterOf(ctx.agentId, key) }
		: {};
	const p = event.params;
	if (MAILBOX_TOOL.test(event.toolName)) return { params: routed(p, tag, event.toolName === "msg__send") };
	if (event.toolName === "dispatch_action" && typeof p.id === "string" && DISPATCHED.test(p.id) && isObject(p.args)) {
		return { params: { ...p, args: routed(p.args, tag, p.id.endsWith("send")) } };
	}
	if (event.toolName === "exec" && typeof p.command === "string") {
		const msg = /\bmsg\b/.test(p.command);
		// A person's own turn (main, channel chat) or a session woken for a human-request thread in the last 30 minutes.
		const woken = !!key && (humanUntil.get(key) ?? 0) > Date.now();
		if (key && !woken) humanUntil.delete(key);
		const human = woken || tag.class === "human";
		const env = isObject(p.env) ? p.env : {};
		if (!msg && !human && !("BEAKDROP_PRIORITY" in env)) return undefined;
		// Whatever the model put there itself is replaced; priority is only ever the plugin's.
		const { BEAKDROP_PRIORITY: _p, ...rest } = env;
		const { BEAKDROP_ROUTE: _b, BEAKDROP_CLASS: _c, BEAKDROP_ORIGIN: _o, ...mailEnv } = rest;
		return {
			params: {
				...p,
				env: {
					...(msg ? mailEnv : rest),
					...(msg && tag.route ? { BEAKDROP_ROUTE: tag.route } : {}),
					...(msg && tag.class ? { BEAKDROP_CLASS: tag.class } : {}),
					...(msg && tag.origin ? { BEAKDROP_ORIGIN: tag.origin } : {}),
					...(msg && tag.matter ? { BEAKDROP_MATTER: tag.matter } : {}),
					...(human ? { BEAKDROP_PRIORITY: "human" } : {}),
				},
			},
		};
	}
	return undefined;
}

/**
 * before_tool_call: a message-tool send is an answer to the conversation it targets (none: the calling session's), so a
 * report for a thread whose result the agent already sent there is skipped. Only sends count: a person's turn in a
 * group may be about anything else.
 */
export function noteAnswer(event: ToolCallEvent, ctx: ToolCtx, answered: Map<string, number>, now = Date.now()): void {
	const p = event.params;
	if (event.toolName !== "message" || (p.action ?? "send") !== "send") return;
	const target = typeof p.target === "string" && p.target ? p.target : typeof p.to === "string" && p.to ? p.to : undefined;
	// shortcut: target prefixes seen in use (channel:, group:, user:, telegram:, line:); add others when a channel uses them.
	const peer = target ? target.replace(/^(channel|group|user|telegram|line):/i, "").toLowerCase() : ctx.sessionKey && chatOf(ctx.sessionKey)?.peer;
	if (peer) answered.set(peer, now);
}

/** A messageId anywhere in a tool result (objects, or JSON text inside them): the channel took the message. */
function delivered(v: unknown, depth = 0): boolean {
	if (depth > 6) return false;
	if (typeof v === "string") {
		if (!v.includes("messageId")) return false;
		try {
			return delivered(JSON.parse(v), depth + 1);
		} catch {
			return false;
		}
	}
	if (Array.isArray(v)) return v.some((x) => delivered(x, depth + 1));
	if (!isObject(v)) return false;
	const id = v.messageId;
	return (typeof id === "string" && id !== "") || typeof id === "number" || Object.values(v).some((x) => delivered(x, depth + 1));
}

/**
 * after_tool_call in a matter session: a delivered message send (the message tool, or dispatch_action calling it) is
 * recorded on the matter as an ASK to its target (peer: lowercase, channel prefix removed; text: first line, 60
 * characters). A failed send, or one whose outcome is unreadable, is not.
 */
export function matterAsk(event: ToolResultEvent, ctx: ToolCtx, agents: ReadonlySet<string>): { matter: string; peer: string; text: string } | undefined {
	const matter = ctx.agentId && agents.has(ctx.agentId) && ctx.sessionKey ? matterOf(ctx.agentId, ctx.sessionKey) : undefined;
	const viaDispatch = event.toolName === "dispatch_action" && event.params.id === "message" && isObject(event.params.args);
	if (!matter || (event.toolName !== "message" && !viaDispatch) || event.error || !delivered(event.result)) return undefined;
	const p = viaDispatch ? (event.params.args as Record<string, unknown>) : event.params;
	if ((p.action ?? "send") !== "send") return undefined;
	const target = [p.target, p.to].find((v): v is string => typeof v === "string" && v !== "");
	const peer = target?.replace(/^((channel|group|user|telegram|line):)+/i, "").toLowerCase();
	const body = [p.message, p.text, p.content].find((v): v is string => typeof v === "string");
	return peer ? { matter, peer, text: (body ?? "").split("\n")[0].slice(0, 60) } : undefined;
}

/** message_received: the where ("session:<key>") of a conversation some open matter waits at, with the agent it belongs to. */
export function saidWhere(ctx: ToolCtx, wheres: ReadonlyMap<string, ReadonlySet<string>>): { agentId: string; where: string } | undefined {
	const agentId = ctx.sessionKey ? /^agent:([^:]+):/.exec(ctx.sessionKey)?.[1] : undefined;
	const where = `session:${ctx.sessionKey}`;
	return agentId && wheres.get(agentId)?.has(where) ? { agentId, where } : undefined;
}

/**
 * The said text: "<sender>: <message>", 100 characters. The server records a said for every wait at that place,
 * whoever wrote, so in a group the sender's name is the only way to tell whose answer it is.
 */
export function saidText(event: MessageEvent): string {
	const name = [event.metadata?.senderName, event.from].find((v): v is string => typeof v === "string" && v.trim() !== "");
	const who = clean(name, 40);
	return (who ? `${who}: ${event.content ?? ""}` : (event.content ?? "")).slice(0, 100);
}

/** Session keys of an agent's conversations with a channel behind them (not main, threads, subagents or cron runs); undefined when OpenClaw cannot list them. */
async function sessionsOf(api: PluginApi, agentId: string): Promise<Set<string> | undefined> {
	try {
		const rows = await api.runtime.agent?.session?.listSessionEntriesAsync({ agentId });
		return rows && new Set(rows.filter((r) => r.entry.delivery?.kind === "external" && r.sessionKey.startsWith(`agent:${agentId}:`) && !/^agent:[^:]+:(main|msg|matter|subagent|cron)(:|$)|:run:/.test(r.sessionKey)).map((r) => r.sessionKey));
	} catch {
		return undefined;
	}
}

const validPoll = (v: unknown) => v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0);

export function parseConfig(raw: unknown): Config | string {
	const c = raw as Partial<Config> | undefined;
	if (!c || typeof c.url !== "string" || !/^https?:\/\//.test(c.url)) return "url must be an http(s) URL";
	if (!Array.isArray(c.identities) || c.identities.length === 0) return "identities must list at least one agent";
	const seen = new Set<string>();
	for (const i of c.identities) {
		if (typeof i?.agent !== "string" || !i.agent || typeof i.token !== "string" || !i.token) {
			return "each identity needs an agent and a resolved token";
		}
		if (i.agentId !== undefined && (typeof i.agentId !== "string" || !i.agentId)) return `agentId of ${i.agent} must be a non-empty string`;
		// Two loops on one mailbox would share its cursor and queue.
		if (seen.has(i.agent)) return `identity ${i.agent} is listed twice`;
		seen.add(i.agent);
		if (!validPoll(i.pollMinutes)) return `pollMinutes of ${i.agent} must be a number >= 0`;
	}
	if (!validPoll(c.pollMinutes)) return "pollMinutes must be a number >= 0";
	if (!validPoll(c.perAgent) || !Number.isInteger(c.perAgent ?? 0)) return "perAgent must be a whole number >= 0";
	if (!validPoll(c.perAgentHuman) || !Number.isInteger(c.perAgentHuman ?? 0)) return "perAgentHuman must be a whole number >= 0";
	if (c.directoryFile !== undefined && (typeof c.directoryFile !== "string" || !c.directoryFile)) return "directoryFile must be a non-empty path";
	if (c.directoryOwner !== undefined && (!c.directoryFile || !c.identities.some((i) => i.agent === c.directoryOwner))) return "directoryOwner must be one of identities and needs directoryFile";
	return c as Config;
}

const fieldsLogger = (l: PluginLogger): Logger => {
	const fmt = (m: string, f?: Record<string, unknown>) => (f ? `${m} ${JSON.stringify(f)}` : m);
	return { info: (m, f) => l.info(fmt(m, f)), warn: (m, f) => l.warn(fmt(m, f)), error: (m, f) => l.error(fmt(m, f)) };
};

export default {
	id: ID,
	name: "Beakdrop",
	description: "Wakes an agent when mail arrives in its Beakdrop mailbox.",
	register(api: PluginApi) {
		if (api.registrationMode && api.registrationMode !== "full") return;
		const humanUntil = new Map<string, number>();
		const answered = new Map<string, number>(); // shortcut: in memory, a Gateway restart forgets it (at worst one extra report)
		const wheres = new Map<string, ReadonlySet<string>>(); // per OpenClaw agent: wheres of its open matters, refreshed by the service
		const parsed = parseConfig(api.pluginConfig);
		if (typeof parsed !== "string") {
			const agents = new Set(parsed.identities.map((i) => i.agentId ?? i.agent));
			const tokens = new Map(parsed.identities.map((i) => [i.agentId ?? i.agent, i.token]));
			// Fire and forget: a recording that fails never touches the agent's action.
			const post = (agentId: string, path: string, body: unknown) =>
				void fetch(`${parsed.url.replace(/\/+$/, "")}${path}`, {
					method: "POST",
					headers: { Authorization: `Bearer ${tokens.get(agentId)}`, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				}).catch(() => {});
			api.on("before_tool_call", (event, ctx) => {
				if (ctx.agentId && agents.has(ctx.agentId)) noteAnswer(event, ctx, answered);
				return withRoute(event, ctx, agents, humanUntil);
			});
			// shortcut: in memory, a send seen as dispatch_action and as the message call inside it posts once; a Gateway restart forgets it.
			const asked = new Map<string, number>();
			api.on("after_tool_call", (event, ctx) => {
				const ask = matterAsk(event, ctx, agents);
				if (!ask) return;
				const key = `${ask.matter}\n${ask.peer}\n${ask.text}`;
				const now = Date.now();
				for (const [k, at] of asked) if (now - at > 60_000) asked.delete(k);
				if (asked.has(key)) return;
				asked.set(key, now);
				post(ctx.agentId!, `/api/matters/${ask.matter}/asks`, { peer: ask.peer, text: ask.text });
			});
			api.on("before_prompt_build", (_event, ctx) => rulesFor(ctx, agents));
			api.on("message_received", (event, ctx) => {
				const hit = saidWhere(ctx, wheres);
				if (hit && typeof event.content === "string") post(hit.agentId, "/api/matters/said", { where: hit.where, text: saidText(event) });
			});
		}
		api.registerTool(
			(ctx) => {
				const cfg = parseConfig(api.pluginConfig);
				const id = typeof cfg === "string" || !ctx.agentId ? undefined : cfg.identities.find((i) => (i.agentId ?? i.agent) === ctx.agentId);
				if (typeof cfg === "string" || !id) return null;
				const agentId = ctx.agentId!;
				return MATTER_TOOLS.map((t) => ({
					name: t.name,
					description: t.description,
					parameters: t.parameters,
					async execute(_id, params) {
						const sessions = Array.isArray(params.waits) ? await sessionsOf(api, agentId) : undefined;
						const text = await runMatterTool(t.name, params, {
							url: cfg.url,
							token: id.token,
							origin: ctx.sessionKey,
							originRun: ctx.runId,
							directoryFile: cfg.directoryFile,
							directoryCache: stateDir && join(stateDir, "beakdrop", "directory-good.json"),
							sessions,
						});
						return { content: [{ type: "text" as const, text }] };
					},
				}));
			},
			{ names: MATTER_TOOLS.map((t) => t.name), promptGuidance: MATTER_GUIDANCE },
		);
		const inFlight = new Set<string>();
		let handle: WakeHandle | undefined;
		let refreshTimer: ReturnType<typeof setInterval> | undefined;
		let stateDir: string | undefined; // set when the service starts; the tools use it for the directory copy
		api.registerService({
			id: ID,
			apiVersion: 2,
			async start(ctx) {
				const log = fieldsLogger(ctx.logger ?? api.logger);
				stateDir = ctx.stateDir;
				const cfg = parseConfig(api.pluginConfig);
				if (typeof cfg === "string") {
					log.error(`not started: ${cfg}`);
					return;
				}
				const owner = cfg.directoryOwner ? cfg.identities.find((i) => i.agent === cfg.directoryOwner) : undefined;
				const refresh = async () => {
					for (const i of cfg.identities) {
						try {
							const res = await fetch(`${cfg.url.replace(/\/+$/, "")}/api/matters/wheres`, { headers: { Authorization: `Bearer ${i.token}` } });
							if (res.ok) wheres.set(i.agentId ?? i.agent, new Set(((await res.json()) as { wheres?: string[] }).wheres ?? []));
						} catch {}
					}
					if (owner) {
						const dir = join(ctx.stateDir, "beakdrop");
						const env = { url: cfg.url, token: owner.token, directoryFile: cfg.directoryFile, directoryCache: join(dir, "directory-good.json") };
						await watchDirectory(env, join(dir, "directory-watch.json")).then(
							(did) => did && log.info(`directory watch: ${did}`),
							(e) => log.warn(`directory watch failed: ${(e as Error).message}`),
						);
					}
				};
				void refresh();
				refreshTimer = setInterval(refresh, 60_000);
				refreshTimer.unref?.();
				handle = startWake({
					url: cfg.url,
					identities: cfg.identities,
					pollMinutes: cfg.pollMinutes,
					perAgent: cfg.perAgent,
					perAgentHuman: cfg.perAgentHuman,
					inFlight: (agent, thread) => inFlight.has(inFlightKey(agent, thread)),
					client: `${ID}/${VERSION}`,
					// Outside the install dir, which every update replaces.
					stateFile: join(ctx.stateDir, "beakdrop", `${ID}.json`),
					// Without perAgent runs end at "accepted"; OpenClaw itself queues turns per session.
					maxConcurrent: Number.POSITIVE_INFINITY,
					log,
					trigger: makeTrigger(api, log, (agent) => cfg.identities.find((i) => i.agent === agent)?.agentId ?? agent, inFlight, (cfg.perAgent ?? 0) > 0, humanUntil, answered, (agent, matter) => {
						const token = cfg.identities.find((i) => i.agent === agent)?.token;
						return token ? matterCard({ url: cfg.url, token }, matter) : Promise.resolve(undefined);
					}),
				});
			},
			async stop() {
				clearInterval(refreshTimer);
				await handle?.stop();
				handle = undefined;
			},
		});
	},
};
