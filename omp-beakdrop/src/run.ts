// Turns a wake event into one `omp -p` run: resume the routed conversation or start a new one, with an explicit policy.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { Logger, TriggerResult, WakeEvent } from "../../core/src/index.ts";
import type { Config, Identity } from "./config.ts";
import { deliver, SOCKET_DIR } from "./direct.ts";
import { MAILBOX_TOOLS, mcpTool, routeSessionId, wakePrompt } from "./route.ts";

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

/** Conversation key for core's no-overlap rule: the route when it will be resumed, else the thread. */
export function conversation(ev: WakeEvent): string {
	return !ev.external && routeSessionId(ev.route) ? ev.route! : ev.thread_id;
}

export interface Plan {
	argv: string[];
	cwd: string;
	resumed: boolean;
}

/**
 * Writes the run's policy as a config overlay: approval mode always-ask, with only the mailbox tools and the policy's
 * built-in tools allowed. A print-mode run cannot answer a prompt, so every other tool (other MCP servers, extension
 * tools) is refused. `--tools` alone does not do this: it limits built-in tools only. Memory and autolearn are off:
 * their tools (learn, retain) skip approval.
 */
export function policyFile(cfg: Config, id: Identity, external: boolean): { file: string; builtins: string[] } {
	const builtins = external ? id.tools.external : id.tools.internal;
	const approval = Object.fromEntries([...MAILBOX_TOOLS.map(t => mcpTool(id.mcpServer, t)), ...builtins].map(t => [t, "allow"]));
	const file = join(dirname(cfg.stateFile), `policy-${id.agent}-${external ? "external" : "internal"}.yml`);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const overlay = { tools: { approvalMode: "always-ask", approval }, memory: { backend: "off" }, autolearn: { enabled: false } };
	writeFileSync(file, JSON.stringify(overlay, null, 1)); // JSON is YAML
	return { file, builtins };
}

/** The omp argv for an event; undefined when the event must be dropped. Never goes through a shell. */
export function plan(cfg: Config, id: Identity, ev: WakeEvent, log: Logger): Plan | undefined {
	const prompt = wakePrompt(ev);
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
		env: { ...process.env, BUN_BE_BUN: undefined, BEAKDROP_WAKE: "1" },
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

export function makeTrigger(cfg: Config, log: Logger, socketDir = SOCKET_DIR) {
	return async (ev: WakeEvent, signal: AbortSignal): Promise<TriggerResult> => {
		const id = cfg.identities.find(i => i.agent === ev.agent);
		if (!id) {
			log.error("event for an identity not in the config", { id: ev.id, agent: ev.agent });
			return "ok";
		}
		const p = plan(cfg, id, ev, log);
		if (!p) return "ok";
		// Only when the routed session would be resumed: never for external mail, never outside roots.
		const sid = p.resumed ? routeSessionId(ev.route) : undefined;
		if (sid && ev.type !== "thread.done") {
			const req = { thread_id: ev.thread_id, seq: ev.seq, event_id: ev.id, type: ev.type };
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
		log.info("waking omp", { id: ev.id, thread: ev.thread_id, resumed: p.resumed, external: ev.external });
		return runOmp(cfg, p, signal, log);
	};
}
