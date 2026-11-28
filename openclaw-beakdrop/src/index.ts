// openclaw-beakdrop: an OpenClaw Gateway service that pulls Beakdrop wake events and starts an agent turn in
// session "msg:<thread_id>" through enqueueSessionEvent. External mail never triggers a turn (v1).
import { join } from "node:path";
import { type Logger, type TriggerResult, type WakeEvent, type WakeHandle, startWake } from "../../core/src/index.ts";

/** Kept equal to package.json "version" (checked by the tests); sent as X-Wake-Client. */
export const VERSION = "0.1.0";
const ID = "openclaw-beakdrop";

// The few OpenClaw plugin API shapes this plugin uses (OpenClaw 2026.11.10).
interface Receipt {
	accepted: Promise<{ ok: boolean; error?: unknown }>;
	settled: Promise<{ status?: string; error?: unknown }>;
}
export interface EnqueueApi {
	runtime: {
		system: {
			enqueueSessionEvent(
				text: string,
				opts: { agentId: string; sessionKey: string; createIfMissing: boolean },
			): Receipt;
		};
	};
}
interface PluginLogger {
	info(msg: string): void;
	warn(msg: string): void;
	error(msg: string): void;
}
interface PluginApi extends EnqueueApi {
	registrationMode?: string;
	pluginConfig?: unknown;
	logger: PluginLogger;
	registerService(service: {
		id: string;
		apiVersion: 2;
		start(ctx: { stateDir: string; logger?: PluginLogger }): Promise<void>;
		stop(): Promise<void>;
	}): void;
}

interface Config {
	url: string;
	identities: Array<{ agent: string; token: string }>;
}

/** Fixed wording (spec §6.5); only ids, numbers and fixed phrases are filled in. */
export function prompt(ev: WakeEvent): string {
	const what = ev.type === "thread.assigned" ? "指派給你" : "新信";
	return [
		`[Mailbox] 信串 ${ev.thread_id} 有${what}（seq ${ev.seq}）。`,
		"請用 msg 的 read 讀這個信串再處理；處理完用 done。",
		"負責人是別人、信裡也沒點名你時，不要動作。",
	].join("\n");
}

const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function makeTrigger(api: EnqueueApi, log: Logger) {
	return async (ev: WakeEvent): Promise<TriggerResult> => {
		if (ev.external) {
			log.info("external mail, not waking (left unread for a person)", { agent: ev.agent, thread: ev.thread_id });
			return "ok";
		}
		// The session key is built only from a plain id; anything else is dropped, never passed to OpenClaw.
		if (!THREAD_ID.test(ev.thread_id) || !Number.isSafeInteger(ev.seq)) {
			log.error("dropping event with unexpected thread id or seq", { agent: ev.agent, event: ev.id });
			return "ok";
		}
		try {
			const r = api.runtime.system.enqueueSessionEvent(prompt(ev), {
				agentId: ev.agent,
				sessionKey: `msg:${ev.thread_id}`,
				createIfMissing: true,
			});
			const accepted = await r.accepted;
			if (!accepted?.ok) {
				log.warn("turn not accepted", { agent: ev.agent, thread: ev.thread_id, error: String(accepted?.error) });
				return "retry";
			}
			// Done once accepted: the Gateway resumes an interrupted turn itself after a restart, so waiting for
			// settled and retrying would run the event twice.
			r.settled.then(
				(s) => s?.status === "failed" && log.warn("turn failed", { agent: ev.agent, thread: ev.thread_id }),
				() => {},
			);
			return "ok";
		} catch (e) {
			log.warn("enqueue failed", { agent: ev.agent, thread: ev.thread_id, error: String(e) });
			return "retry";
		}
	};
}

function parseConfig(raw: unknown): Config | string {
	const c = raw as Partial<Config> | undefined;
	if (!c || typeof c.url !== "string" || !/^https?:\/\//.test(c.url)) return "url must be an http(s) URL";
	if (!Array.isArray(c.identities) || c.identities.length === 0) return "identities must list at least one agent";
	for (const i of c.identities) {
		if (typeof i?.agent !== "string" || !i.agent || typeof i.token !== "string" || !i.token) {
			return "each identity needs an agent and a resolved token";
		}
	}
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
		let handle: WakeHandle | undefined;
		api.registerService({
			id: ID,
			apiVersion: 2,
			async start(ctx) {
				const log = fieldsLogger(ctx.logger ?? api.logger);
				const cfg = parseConfig(api.pluginConfig);
				if (typeof cfg === "string") {
					log.error(`not started: ${cfg}`);
					return;
				}
				handle = startWake({
					url: cfg.url,
					identities: cfg.identities,
					client: `${ID}/${VERSION}`,
					// Outside the install dir, which every update replaces.
					stateFile: join(ctx.stateDir, "beakdrop", `${ID}.json`),
					// Runs end at "accepted"; OpenClaw itself queues turns per session.
					maxConcurrent: Number.POSITIVE_INFINITY,
					log,
					trigger: makeTrigger(api, log),
				});
			},
			async stop() {
				await handle?.stop();
				handle = undefined;
			},
		});
	},
};
