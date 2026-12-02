// Direct delivery (W3b): an interactive omp session listens on a per-session Unix socket; the wake service hands it
// the event there instead of resuming (which would fork a session that is open). One JSON line each way.
//
// Who can connect: the socket lives in ~/.omp/run/beakdrop, a directory the extension keeps at mode 0700 and refuses
// to use unless the current user owns it. Connecting needs search permission on that directory, so only this user
// (and root) can reach it; anyone who can is already able to run omp as this user. A wake request carries only ids
// and numbers; a dispatch request adds the sender address and the subject, which go into a fixed template on one line.
import { lstatSync, mkdirSync, chmodSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { noticePrompt } from "./dispatch.ts";
import { wakePrompt } from "./route.ts";

export const SOCKET_DIR = join(homedir(), ".omp", "run", "beakdrop");
const MAX_LINE = 4096;

export function socketPath(sessionId: string, dir = SOCKET_DIR): string {
	return join(dir, `${sessionId}.sock`);
}

export type DirectRequest =
	| { thread_id: string; seq: number; event_id: number; type: "message.created" | "thread.assigned" }
	/** New mail the dispatcher assigned to this session. */
	| { type: "dispatch"; thread_id: string; from: string; subject: string };

/** A request turned into the prompt for the conversation; `dispatched` marks a thread this session should take over. */
export interface Delivery {
	prompt: string;
	thread: string;
	dispatched: boolean;
}

const ADDRESS = /^[^\s@]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/** The delivery for a request line, or undefined unless it is exactly a valid DirectRequest. */
export function requestPrompt(line: string): Delivery | undefined {
	let r: unknown;
	try {
		r = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof r !== "object" || r === null || Array.isArray(r)) return undefined;
	const o = r as Record<string, unknown>;
	const keys = Object.keys(o).sort().join(",");
	if (typeof o.thread_id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(o.thread_id)) return undefined;
	if (o.type === "dispatch") {
		if (keys !== "from,subject,thread_id,type" || typeof o.from !== "string" || !ADDRESS.test(o.from) || typeof o.subject !== "string") return undefined;
		return { prompt: noticePrompt(o.thread_id, o.from, o.subject), thread: o.thread_id, dispatched: true };
	}
	if (keys !== "event_id,seq,thread_id,type") return undefined;
	if (typeof o.seq !== "number" || !Number.isSafeInteger(o.event_id)) return undefined;
	if (o.type !== "message.created" && o.type !== "thread.assigned") return undefined;
	// Direct delivery is never used for threads with external mail (the service checks), so external is fixed false.
	const prompt = wakePrompt({ type: o.type, thread_id: o.thread_id, seq: o.seq, external: false });
	return prompt ? { prompt, thread: o.thread_id, dispatched: false } : undefined;
}

/** Creates the socket directory (0700) and checks it is a real directory owned by this user. */
function ensureDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const st = lstatSync(dir);
	if (!st.isDirectory() || st.uid !== process.getuid!()) throw new Error(`${dir} is not a directory owned by this user`);
	if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/**
 * Listens on the session's socket; each valid request is passed to `deliver` and acknowledged.
 * Returns a close function that also removes the socket file.
 */
export async function serve(sessionId: string, deliver: (d: Delivery) => void, dir = SOCKET_DIR): Promise<() => void> {
	ensureDir(dir);
	const path = socketPath(sessionId, dir);
	// A leftover file from a crashed process blocks listen. The id is unique per session and omp forks a session that
	// is already open, so no live listener owns it.
	rmSync(path, { force: true });
	const server: Server = createServer(sock => {
		let buf = "";
		sock.setTimeout(5000, () => sock.destroy());
		sock.on("error", () => {});
		sock.on("data", (b: Buffer) => {
			buf += b.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0) {
				if (buf.length > MAX_LINE) sock.destroy();
				return;
			}
			const req = buf.length <= MAX_LINE ? requestPrompt(buf.slice(0, nl)) : undefined;
			let ok = false;
			if (req) {
				try {
					deliver(req);
					ok = true;
				} catch {}
			}
			sock.end(`${JSON.stringify({ ok })}\n`);
		});
	});
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	server.once("error", reject);
	server.listen(path, () => resolve());
	await promise;
	chmodSync(path, 0o600);
	return () => {
		server.close();
		rmSync(path, { force: true });
	};
}

export type DirectResult = "delivered" | "rejected" | "unavailable";

/**
 * Hands an event to the open session, if any. "unavailable" (no socket, nobody listening, or no answer in time)
 * removes the socket file, so the caller resumes instead; "rejected" means the session answered but refused.
 */
export function deliver(sessionId: string, req: DirectRequest, timeoutMs = 5000, dir = SOCKET_DIR): Promise<DirectResult> {
	const path = socketPath(sessionId, dir);
	const { promise, resolve } = Promise.withResolvers<DirectResult>();
	let buf = "";
	let settled = false;
	const sock = createConnection(path);
	const finish = (r: DirectResult) => {
		if (settled) return;
		settled = true;
		sock.destroy();
		if (r === "unavailable") rmSync(path, { force: true });
		resolve(r);
	};
	sock.setTimeout(timeoutMs, () => finish("unavailable"));
	sock.on("error", () => finish("unavailable"));
	sock.on("connect", () => sock.write(`${JSON.stringify(req)}\n`));
	sock.on("data", (b: Buffer) => {
		buf += b.toString("utf8");
		const nl = buf.indexOf("\n");
		if (nl < 0) return;
		let ok = false;
		try {
			const r: unknown = JSON.parse(buf.slice(0, nl));
			ok = typeof r === "object" && r !== null && "ok" in r && r.ok === true;
		} catch {}
		finish(ok ? "delivered" : "rejected");
	});
	sock.on("close", () => finish("unavailable"));
	return promise;
}
