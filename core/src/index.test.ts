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
	assert.equal(seen[0]["x-wake-protocol"], "1");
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
