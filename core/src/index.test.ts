import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type WakeEvent, type WakeHandle, type WakeOptions, startWake } from "./index.ts";

const quiet = { info() {}, warn() {}, error() {} };

/** Fake Mailbox: every connection is handed to `onConnect`, which writes SSE and decides when to end. */
async function fakeMailbox(onConnect: (res: ServerResponse, headers: IncomingHttpHeaders, n: number) => void) {
	let n = 0;
	const server = createServer((req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.flushHeaders();
		onConnect(res, req.headers, n++);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url, close: () => (server.closeAllConnections(), server.close()) };
}

const sse = (id: number, type: string, thread: string) =>
	`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ type, agent: "a", thread_id: thread, seq: id, external: false })}\n\n`;

async function until(cond: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

function opts(url: string, stateFile: string, extra: Partial<WakeOptions>): WakeOptions {
	return {
		url,
		identities: [{ agent: "a", token: "t" }],
		client: "test/0",
		stateFile,
		log: quiet,
		trigger: async () => "ok",
		...extra,
	};
}

const readState = (f: string) => JSON.parse(readFileSync(f, "utf8"));

test("delivers events split across CRLF chunks, saves cursor, resumes with Last-Event-ID", async () => {
	const seen: IncomingHttpHeaders[] = [];
	const mb = await fakeMailbox((res, h) => {
		seen.push(h);
		if (seen.length > 1) return;
		res.write(": hb\r\n\r\n");
		const crlf = sse(1, "message.created", "T1").replaceAll("\n", "\r\n");
		res.write(crlf.slice(0, 6)); // ends in the middle of "id: 1\r\n"
		setTimeout(() => res.write(crlf.slice(6) + sse(2, "thread.assigned", "T2")), 20);
	});
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const got: WakeEvent[] = [];
	let h = startWake(opts(mb.url, file, { trigger: async (e) => (got.push(e), "ok") }));
	await until(() => got.length === 2);
	await h.stop();
	assert.deepEqual(got.map((e) => [e.id, e.thread_id]), [[1, "T1"], [2, "T2"]]);
	assert.equal(seen[0]["x-wake-protocol"], "3");
	assert.equal(seen[0]["x-wake-client"], "test/0");
	assert.equal(seen[0].authorization, "Bearer t");
	assert.equal(seen[0]["last-event-id"], undefined);
	const s = readState(file);
	assert.equal(s.identities.a.cursor, 2);
	assert.deepEqual(s.identities.a.queue, []);

	h = startWake(opts(mb.url, file, {}));
	await until(() => seen.length === 2);
	await h.stop();
	mb.close();
	assert.equal(seen[1]["last-event-id"], "2");
	assert.notEqual(seen[1]["x-wake-instance"], seen[0]["x-wake-instance"]);
});

test("no overlap per thread, coalesces waiting runs, thread.done cancels them", async () => {
	let conn!: ServerResponse;
	const mb = await fakeMailbox((res, _h, n) => {
		if (n === 0) conn = res;
	});
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const got: number[] = [];
	const release = Promise.withResolvers<void>();
	const h = startWake(opts(mb.url, file, { trigger: async (e) => (got.push(e.id), await release.promise, "ok") }));
	await until(() => conn !== undefined);
	conn.write(sse(1, "message.created", "T1") + sse(2, "message.created", "T1") + sse(3, "message.created", "T1"));
	conn.write(sse(4, "message.created", "T2"));
	await until(() => got.length === 2);
	assert.deepEqual(got, [1, 4]);
	const waiting = () => readState(file).identities.a.queue.filter((q: { running?: boolean }) => !q.running);
	assert.deepEqual(waiting().map((q: { event: WakeEvent }) => q.event.id), [3]);

	conn.write(sse(5, "thread.done", "T1"));
	await until(() => readState(file).identities.a.cursor === 5);
	assert.deepEqual(waiting(), []);
	release.resolve();
	await until(() => readState(file).identities.a.queue.length === 0);
	await h.stop();
	mb.close();
	assert.deepEqual(got, [1, 4]);
});

test("a human thread's thread.done with an origin runs once as a report; a plain thread.done does not", async () => {
	let conn!: ServerResponse;
	const mb = await fakeMailbox((res, _h, n) => {
		if (n === 0) conn = res;
	});
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const got: WakeEvent[] = [];
	const h = startWake(opts(mb.url, file, { trigger: async (e) => (got.push(e), "ok") }));
	await until(() => conn !== undefined);
	const done = (id: number, thread: string, extra: object) =>
		`id: ${id}\nevent: thread.done\ndata: ${JSON.stringify({ type: "thread.done", agent: "a", thread_id: thread, seq: id, external: false, ...extra })}\n\n`;
	conn.write(done(1, "T1", {}) + done(2, "T2", { human: true }) + done(3, "T3", { human: true, origin: "agent:a:telegram:direct:9", delivered_at: 5 }));
	await until(() => readState(file).identities.a.cursor === 3 && readState(file).identities.a.queue.length === 0);
	await h.stop();
	mb.close();
	assert.deepEqual(got.map((e) => [e.thread_id, e.origin, e.delivered_at]), [["T3", "agent:a:telegram:direct:9", 5]]);
});

test("retry schedules the next attempt; stop() aborts runs and keeps them queued", async () => {
	const mb = await fakeMailbox((res, _h, n) => {
		if (n === 0) res.write(sse(1, "message.created", "T1") + sse(2, "message.created", "T2"));
	});
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const started: number[] = [];
	const h = startWake(
		opts(mb.url, file, {
			trigger: async (e, signal) => {
				started.push(e.id);
				if (e.id === 1) return "retry";
				await new Promise((r) => signal.addEventListener("abort", r));
				return "retry";
			},
		}),
	);
	await until(() => started.length === 2);
	const t0 = Date.now();
	await h.stop();
	mb.close();
	const q = readState(file).identities.a.queue as { event: WakeEvent; attempts: number; nextAt: number; running?: boolean }[];
	const byId = Object.fromEntries(q.map((x) => [x.event.id, x]));
	assert.equal(byId[1].attempts, 1);
	assert.ok(byId[1].nextAt >= t0 + 50_000);
	assert.equal(byId[2].attempts, 0);
	assert.ok(!byId[2].running);
});

test("shouldDrain: closes connections, waits for running triggers, then resolves done", async () => {
	let connects = 0;
	const mb = await fakeMailbox((res) => {
		connects++;
		res.end(sse(1, "message.created", "T1"));
	});
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const release = Promise.withResolvers<void>();
	let draining = false;
	let started = false;
	let finished = false;
	const h: WakeHandle = startWake(
		opts(mb.url, file, {
			shouldDrain: () => draining,
			trigger: async () => ((started = true), (draining = true), await release.promise, "ok"),
		}),
	);
	void h.done.then(() => (finished = true));
	await until(() => started);
	// Real wait on purpose: the drain check runs after core's own 1 s (±20%) reconnect backoff timer.
	await new Promise((r) => setTimeout(r, 1500));
	assert.equal(finished, false);
	assert.equal(readState(file).identities.a.queue.length, 1);
	release.resolve();
	await until(() => finished, 4000);
	mb.close();
	assert.equal(connects, 1);
	assert.deepEqual(readState(file).identities.a.queue, []);
});

/** Fake Mailbox for scheduled checks: the wake stream stays open and silent; /api/threads answers `threads`; no matters (404). */
async function pollMailbox(threads: unknown[]) {
	const seen: Array<{ url?: string; auth?: string }> = [];
	const server = createServer((req, res) => {
		if (req.url?.startsWith("/api/matters")) return void res.writeHead(404).end();
		if (req.url?.startsWith("/api/threads")) {
			seen.push({ url: req.url, auth: req.headers.authorization });
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ threads }));
			return;
		}
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.flushHeaders();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url, seen, close: () => (server.closeAllConnections(), server.close()) };
}

const thread = (id: string, extra: Record<string, unknown> = {}) => ({ id, last_seq: 3, unread: 1, external: false, ...extra });

test("scheduled check wakes unread non-external threads, skips external, read and in-flight ones", async () => {
	const mb = await pollMailbox([
		thread("T1", { route: "r:1" }),
		thread("EXT", { external: true }),
		thread("READ", { unread: 0 }),
		thread("BUSY"),
	]);
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const got: WakeEvent[] = [];
	const h = startWake(
		opts(mb.url, file, {
			firstPollMs: 10,
			inFlight: (_a, t) => t === "BUSY",
			trigger: async (e) => (got.push(e), "ok"),
		}),
	);
	await until(() => got.length === 1);
	await h.stop();
	mb.close();
	assert.deepEqual(got, [{ id: 0, type: "message.created", agent: "a", thread_id: "T1", seq: 3, external: false, route: "r:1" }]);
	assert.equal(mb.seen[0].url, "/api/threads?folder=inbox&unread=1&limit=50");
	assert.equal(mb.seen[0].auth, "Bearer t");
	assert.equal(readState(file).identities.a.cursor, undefined);
});

test("scheduled check skips a thread that is queued or running", async () => {
	const mb = await pollMailbox([thread("T1")]);
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	let starts = 0;
	const h = startWake(
		opts(mb.url, file, {
			pollMinutes: 0.0005, // 30 ms
			firstPollMs: 10,
			trigger: (_e, signal) => (starts++, new Promise((r) => signal.addEventListener("abort", () => r("retry")))),
		}),
	);
	await until(() => mb.seen.length >= 3);
	await h.stop();
	mb.close();
	assert.equal(starts, 1);
});

test("pollMinutes 0 turns checks off; an identity value overrides the plugin one", async () => {
	const mb = await pollMailbox([thread("T1")]);
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const got: string[] = [];
	const h = startWake(
		opts(mb.url, file, {
			pollMinutes: 5,
			firstPollMs: 10,
			identities: [
				{ agent: "a", token: "t", pollMinutes: 0 },
				{ agent: "b", token: "u" },
			],
			trigger: async (e) => (got.push(e.agent), "ok"),
		}),
	);
	await until(() => got.length === 1);
	await new Promise((r) => setTimeout(r, 100));
	await h.stop();
	mb.close();
	assert.deepEqual(got, ["b"]);
	assert.equal(mb.seen.length, 1);
});

test("a person identity (403 on the stream) is not retried and not polled; failed checks never crash", async () => {
	let streams = 0;
	let checks = 0;
	const server = createServer((req, res) => {
		if (req.url?.startsWith("/api/threads")) checks++;
		else streams++;
		res.writeHead(403).end();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const h = startWake(opts(url, file, { firstPollMs: 200 }));
	await new Promise((r) => setTimeout(r, 400));
	await h.stop();
	server.closeAllConnections();
	server.close();
	assert.equal(streams, 1);
	assert.equal(checks, 0);

	// Unreachable server: the check fails quietly and the loop survives.
	const h2 = startWake(opts("http://127.0.0.1:1", file, { firstPollMs: 10, pollMinutes: 0.0005 }));
	await new Promise((r) => setTimeout(r, 150));
	await h2.stop();
});

test("matter events coalesce per matter and type; matter.done runs only with an origin (matter.due: due.test.ts)", async () => {
	let conn!: ServerResponse;
	const mb = await fakeMailbox((res, _h, n) => {
		if (n === 0) conn = res;
	});
	const file = join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
	const got: number[] = [];
	const release = Promise.withResolvers<void>();
	const h = startWake(
		opts(mb.url, file, {
			trigger: async (e) => {
				got.push(e.id);
				if (e.id === 1) await release.promise;
				return "ok";
			},
		}),
	);
	await until(() => conn !== undefined);
	const ev = (id: number, type: string, matter: string, extra: object = {}) =>
		`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ type, agent: "a", thread_id: "", matter_id: matter, seq: 0, external: false, ...extra })}\n\n`;
	conn.write(ev(1, "matter.note", "T2001"));
	await until(() => got.length === 1);
	conn.write(ev(2, "matter.note", "T2001") + ev(3, "matter.note", "T2001") + ev(4, "matter.delivered", "T2001") + ev(5, "matter.note", "T2002"));
	conn.write(ev(6, "matter.done", "T2003", { result: "done" }) + ev(7, "matter.done", "T2004", { result: "done", origin: "agent:a:main" }));
	await until(() => readState(file).identities.a.cursor === 7);
	release.resolve();
	await until(() => readState(file).identities.a.queue.length === 0 && got.length === 5);
	await h.stop();
	mb.close();
	assert.deepEqual(got.toSorted((a, b) => a - b), [1, 3, 4, 5, 7]);
});
