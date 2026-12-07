// Turns a wake event into one `omp -p` run: resume the routed conversation or start a new one, with an explicit policy.
// With `dispatch` set, mail from another agent first goes to an open session: the routed one, else the one the
// dispatcher picks from the status cards (dispatch.ts).
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { isReport, type Logger, type TriggerResult, type WakeEvent } from "../../core/src/index.ts";
import { duePrompt } from "../../core/src/due.ts";
import { MATTER_TOOLS, matterCard } from "../../core/src/matter.ts";
import { CARD_DIR, liveCards } from "./card.ts";
import type { Config, Identity } from "./config.ts";
import { deliver, SOCKET_DIR, socketPath } from "./direct.ts";
import { dispatchPrompt, getThread, ownAddress, parseChoice, reply, runDispatcher } from "./dispatch.ts";
import { WAKE } from "./prompts.gen.ts";
import { MAILBOX_TOOLS, mcpTool, matterPrompt, routeSessionId, wakePrompt } from "./route.ts";

/** Session file and its recorded cwd for an omp session id, or undefined when not found. */
export function findSession(sessionsDir: string, id: string): { file: string; cwd: string } | undefined {
	let dirs: string[];
	try {
		dirs = readdirSync(sessionsDir);
	} catch {
		return undefined;
	}
	for (const d of dirs) {
		let names: string[];
		try {
			names = readdirSync(join(sessionsDir, d));
		} catch {
			continue;
		}
		const name = names.find(n => n.endsWith(`_${id}.jsonl`));
		if (!name) continue;
		const file = join(sessionsDir, d, name);
		const cwd = sessionCwd(file, id);
		return cwd ? { file, cwd } : undefined;
	}
	return undefined;
}

// The "session" header line is among the first lines (a title line may precede it).
function sessionCwd(file: string, id: string): string | undefined {
	const buf = Buffer.alloc(16384);
	const fd = openSync(file, "r");
	let n: number;
	try {
		n = readSync(fd, buf, 0, buf.length, 0);
	} finally {
		closeSync(fd);
	}
	for (const line of buf.subarray(0, n).toString("utf8").split("\n").slice(0, 8)) {
		try {
			const h = JSON.parse(line) as { type?: string; id?: string; cwd?: unknown };
			if (h.type === "session") return h.id === id && typeof h.cwd === "string" ? h.cwd : undefined;
		} catch {}
	}
	return undefined;
}

/** Compares real paths: omp records the shell's cwd, which may go through a symlink (/tmp, a linked home). */
export function underRoots(dir: string, roots: string[]): boolean {
	const real = (p: string) => {
		try {
			return realpathSync(p);
		} catch {
			return p;
		}
	};
	const d = real(dir);
	return roots.some(r => {
		const rel = relative(real(r), d);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	});
}

/** Conversation key for core's no-overlap rule: the matter, else the route when it will be resumed, else the thread. */
export function conversation(ev: WakeEvent): string {
	if (ev.matter_id) return ev.matter_id;
	return !ev.external && routeSessionId(ev.route) ? ev.route! : ev.thread_id;
}

export interface Plan {
	argv: string[];
	cwd: string;
	resumed: boolean;
	/** Added to the run's environment. */
	env?: Record<string, string>;
}

/**
 * Writes the run's policy as a config overlay: approval mode always-ask, with only the mailbox tools and the policy's
 * built-in tools allowed. A print-mode run cannot answer a prompt, so every other tool (other MCP servers, extension
 * tools) is refused. `--tools` alone does not do this: it limits built-in tools only. Memory and autolearn are off:
 * their tools (learn, retain) skip approval.
 */
export function policyFile(cfg: Config, id: Identity, external: boolean): { file: string; builtins: string[] } {
	const builtins = external ? id.tools.external : id.tools.internal;
	// External mail is untrusted: its run gets no matter tools.
	const matter = external ? [] : MATTER_TOOLS.map(t => t.name);
	const approval = Object.fromEntries([...MAILBOX_TOOLS.map(t => mcpTool(id.mcpServer, t)), ...builtins, ...matter].map(t => [t, "allow"]));
	const file = join(dirname(cfg.stateFile), `policy-${id.agent}-${external ? "external" : "internal"}.yml`);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const overlay = { tools: { approvalMode: "always-ask", approval }, memory: { backend: "off" }, autolearn: { enabled: false } };
	writeFileSync(file, JSON.stringify(overlay, null, 1)); // JSON is YAML
	return { file, builtins };
}

/** The omp argv for an event; undefined when the event must be dropped. Never goes through a shell. */
export function plan(cfg: Config, id: Identity, ev: WakeEvent, log: Logger, text?: string): Plan | undefined {
	const prompt = text ?? wakePrompt(ev);
	if (!prompt) {
		log.warn("dropping event with an unexpected thread id or seq", { id: ev.id });
		return undefined;
	}
	const policy = policyFile(cfg, id, ev.external);
	const common = [
		"-p",
		"--mode", "json",
		"--no-title",
		"--no-lsp",
		"--max-time", String(cfg.maxTime),
		"--config", policy.file,
		"--approval-mode", "always-ask",
		"--tools", [mcpTool(id.mcpServer, "read"), ...policy.builtins].join(","),
	];
	const sid = ev.external ? undefined : routeSessionId(ev.route);
	if (sid) {
		const s = findSession(cfg.sessionsDir, sid);
		if (s && underRoots(s.cwd, id.roots)) return { argv: [...common, "--resume", s.file, prompt], cwd: s.cwd, resumed: true };
		log.info(s ? "routed session is outside roots; starting a new one" : "routed session not found; starting a new one", { id: ev.id });
	}
	return { argv: [...common, prompt], cwd: id.roots[0]!, resumed: false };
}

/** Runs omp; "retry" on a non-zero exit, a timeout or an abort. */
export function runOmp(cfg: Config, p: Plan, signal: AbortSignal, log: Logger): Promise<TriggerResult> {
	const { promise, resolve } = Promise.withResolvers<TriggerResult>();
	const child = spawn(cfg.omp, p.argv, {
		cwd: p.cwd,
		// BUN_BE_BUN runs this service on omp's embedded Bun; inherited, it would turn omp itself into Bun.
		env: { ...process.env, BUN_BE_BUN: undefined, BEAKDROP_WAKE: "1", BEAKDROP_MATTER: undefined, ...p.env },
		stdio: ["ignore", "ignore", "pipe"],
	});
	let stderr = "";
	child.stderr!.on("data", (b: Buffer) => {
		stderr = (stderr + b.toString("utf8")).slice(-2000);
	});
	const kill = () => {
		child.kill("SIGTERM");
		setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
	};
	// omp stops itself at --max-time; this only catches a hung process.
	const watchdog = setTimeout(kill, (cfg.maxTime + 120) * 1000);
	signal.addEventListener("abort", kill, { once: true });
	const finish = (result: TriggerResult) => {
		clearTimeout(watchdog);
		signal.removeEventListener("abort", kill);
		resolve(result);
	};
	child.on("error", err => {
		log.error("cannot start omp", { err: String(err) });
		finish("retry");
	});
	child.on("close", (code, sig) => {
		if (code === 0 && !signal.aborted) {
			log.info("omp run finished");
			return finish("ok");
		}
		log.warn("omp run failed", { code, signal: sig, stderr: stderr.trim() });
		finish("retry");
	});
	return promise;
}

/**
 * A matter.* event: a new omp run whose prompt is a fixed line plus the matter's card. matter.done (only sent with an
 * origin) resumes the conversation the matter was created in when that is one of ours; the others get a new one. The
 * run's msg calls carry the matter (BEAKDROP_MATTER). A matter.due for several matters (core's due agenda) is one new
 * run with every card and no BEAKDROP_MATTER.
 */
async function matterRun(cfg: Config, id: Identity, ev: WakeEvent, signal: AbortSignal, log: Logger): Promise<TriggerResult> {
	const batch = ev.type === "matter.due" && Array.isArray(ev.due_matters) && ev.due_matters.length > 1 ? ev.due_matters : undefined;
	if (batch) {
		const head = duePrompt(batch, WAKE);
		if (!head) {
			log.warn("dropping a due agenda with an unexpected matter id", { id: ev.id });
			return "ok";
		}
		const cards = await Promise.all(batch.map(m => matterCard({ url: cfg.url, token: id.token }, m.id)));
		const p = plan(cfg, id, ev, log, [head, ...batch.map((m, i) => cards[i] ?? m.id)].join("\n\n"));
		if (!p) return "ok";
		log.info("waking omp for due matters", { id: ev.id, matters: batch.map(m => m.id) });
		return runOmp(cfg, p, signal, log);
	}
	const line = matterPrompt(ev);
	if (!line || (ev.type === "matter.done" && !isReport(ev))) {
		log.warn("dropping matter event with an unexpected matter id or no origin", { id: ev.id });
		return "ok";
	}
	const card = await matterCard({ url: cfg.url, token: id.token }, ev.matter_id!);
	const report = ev.type === "matter.done";
	const p = plan(cfg, id, { ...ev, route: report ? ev.origin : undefined }, log, card ? `${line}\n${card}` : line);
	if (!p) return "ok";
	log.info("waking omp for a matter", { id: ev.id, matter: ev.matter_id, type: ev.type, resumed: p.resumed });
	return runOmp(cfg, report ? p : { ...p, env: { BEAKDROP_MATTER: ev.matter_id! } }, signal, log);
}

/**
 * Mail from another agent of this mailbox, when no open session took it by its route: the dispatcher picks an open
 * session and this code notifies it; when none fits, a thread this identity has not written in gets the configured
 * reply. undefined: not handled here (mail from people, a thread this identity is in, no `dispatch` config).
 */
async function dispatchMail(
	cfg: Config,
	id: Identity,
	ev: WakeEvent,
	signal: AbortSignal,
	log: Logger,
	self: Map<string, string>,
	handedOver: Map<string, { seq: number; session: string }>,
	socketDir: string,
	cardDir: string,
): Promise<TriggerResult | undefined> {
	if (!id.dispatch || ev.external) return undefined;
	let me = self.get(id.agent);
	if (!me) self.set(id.agent, (me = await ownAddress(cfg, id)));
	const t = await getThread(cfg, id, ev.thread_id);
	const m = t.messages.find(x => x.seq === ev.seq) ?? t.messages.at(-1);
	const domain = me.slice(me.indexOf("@"));
	if (!m || m.external || m.from === me || !m.from.endsWith(domain)) return undefined;
	const cards = liveCards(cardDir).filter(c => existsSync(socketPath(c.session, socketDir)));
	// The scheduled check lists a thread again while it is unread: a session already told about this message keeps it.
	const prior = handedOver.get(ev.thread_id);
	if (prior && prior.seq >= m.seq && cards.some(c => c.session === prior.session)) return "ok";
	if (cards.length > 0) {
		const out = await runDispatcher(cfg, id.dispatch.model, dispatchPrompt(m, t.subject, cards), dirname(cfg.stateFile), signal);
		const choice = parseChoice(out, cards.map(c => c.session));
		if (!choice) {
			log.warn("dispatcher gave no valid answer", { id: ev.id, thread: ev.thread_id });
			return "retry";
		}
		log.info("dispatcher chose", { id: ev.id, thread: ev.thread_id, session: choice.session ?? "none", reason: choice.reason, cards: cards.length, tokens: choice.tokens });
		if (choice.session) {
			const r = await deliver(choice.session, { type: "dispatch", thread_id: ev.thread_id, from: m.from, subject: t.subject.slice(0, 200) }, 5000, socketDir);
			if (r === "delivered") {
				handedOver.set(ev.thread_id, { seq: m.seq, session: choice.session });
				return "ok";
			}
			log.warn("chosen session did not take the mail", { id: ev.id, session: choice.session, result: r });
			return "retry"; // an unavailable socket is gone now, so the next try sees one card less
		}
	}
	if (t.messages.some(x => x.from === me)) return undefined;
	await reply(cfg, id, m.id, id.dispatch.reply);
	log.info("no open session for the mail; replied", { id: ev.id, thread: ev.thread_id, cards: cards.length });
	return "ok";
}

export function makeTrigger(cfg: Config, log: Logger, socketDir = SOCKET_DIR, cardDir = CARD_DIR) {
	const self = new Map<string, string>();
	const handedOver = new Map<string, { seq: number; session: string }>(); // shortcut: grows by one entry per dispatched thread until restart; prune if it ever matters
	return async (ev: WakeEvent, signal: AbortSignal): Promise<TriggerResult> => {
		const id = cfg.identities.find(i => i.agent === ev.agent);
		if (!id) {
			log.error("event for an identity not in the config", { id: ev.id, agent: ev.agent });
			return "ok";
		}
		if (ev.type.startsWith("matter.")) return matterRun(cfg, id, ev, signal, log);
		const p = plan(cfg, id, ev, log);
		if (!p) return "ok";
		// Only when the routed session would be resumed: never for external mail, never outside roots.
		const sid = p.resumed ? routeSessionId(ev.route) : undefined;
		if (sid && ev.type !== "thread.done") {
			const req = { thread_id: ev.thread_id, seq: ev.seq, event_id: ev.id, type: ev.type as "message.created" | "thread.assigned" };
			const r = await deliver(sid, req, 5000, socketDir);
			if (r === "delivered") {
				log.info("delivered into the open conversation", { id: ev.id, thread: ev.thread_id });
				return "ok";
			}
			if (r === "rejected") {
				log.warn("open conversation refused the event", { id: ev.id });
				return "retry";
			}
		}
		try {
			const r = await dispatchMail(cfg, id, ev, signal, log, self, handedOver, socketDir, cardDir);
			if (r) return r;
		} catch (err) {
			log.warn("dispatch failed", { id: ev.id, thread: ev.thread_id, err: String(err) });
			return "retry";
		}
		log.info("waking omp", { id: ev.id, thread: ev.thread_id, resumed: p.resumed, external: ev.external });
		return runOmp(cfg, p, signal, log);
	};
}
