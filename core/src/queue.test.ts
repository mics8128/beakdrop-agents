// perAgent mode: one mail turn per identity, live events first, handled seq instead of unread.
// Real time on purpose (like index.test.ts): core talks HTTP to a fake Mailbox; the short sleeps only give a turn that
// must not start the chance to start.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type WakeEvent, type WakeOptions, startWake } from "./index.ts";

const quiet = { info() {}, warn() {}, error() {} };

type Msg = { seq: number; folder: "inbox" | "sent"; read?: boolean; cc?: boolean };
type FakeThread = { done?: boolean; assignee?: string; seen?: number; msgs: Msg[] };

/** The server's derived state, reduced to one agent: the last word decides (to it: action; only cc: fyi; its own: waiting). */
function myState(t: FakeThread) {
	const last = t.msgs.at(-1);
	return t.done ? "done" : (t.seen ?? 0) >= (last?.seq ?? 0) ? "fyi" : last?.folder === "sent" ? "waiting" : last?.cc ? "fyi" : "action";
}

/** A stateful Mailbox: thread list (state=action), one thread, and a wake stream the test writes to. */
async function mailbox(threads: Record<string, FakeThread>) {
	let seq = 0;
	let conn: ServerResponse | undefined;
	const mb = {
		polls: 0,
		/** A message to the agent; returns its seq. */
		send(id: string, cc = false) {
			(threads[id] ??= { msgs: [] }).msgs.push({ seq: ++seq, folder: "inbox", ...(cc ? { cc } : {}) });
			return seq;
		},
		/** The agent replies. */
		reply(id: string) {
			threads[id].msgs.push({ seq: ++seq, folder: "sent" });
		},
		/** The agent reads a thread (msg read marks it read). */
		read(id: string) {
			for (const m of threads[id].msgs) m.read = true;
		},
		/** A live event for the newest message of a thread, as the server sends it for urgent mail. */
		event(id: string, cc = false, human = false) {
			const s = mb.send(id, cc);
			conn?.write(`id: ${s}\nevent: message.created\ndata: ${JSON.stringify({ type: "message.created", agent: "a", thread_id: id, seq: s, external: false, ...(human ? { human: true } : {}) })}\n\n`);
		},
		/** A thread.sla_* event; carries no new message. */
		sla(id: string, type: string, n: number) {
			conn?.write(`id: ${n}\nevent: ${type}\ndata: ${JSON.stringify({ type, agent: "a", thread_id: id, seq: 1, external: false, human: true, minutes: 10 })}\n\n`);
		},
		connected: () => conn !== undefined,
		url: "",
		close: () => {},
	};
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "", "http://x");
		const path = url.pathname;
		const json = (v: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(v));
		if (path === "/api/threads") {
			mb.polls++;
			const list = Object.entries(threads).flatMap(([id, t]) => {
				if (url.searchParams.get("state") !== "action" || myState(t) !== "action") return [];
				const unread = t.msgs.filter((m) => m.folder === "inbox" && !m.read).length;
				return [{ id, last_seq: Math.max(...t.msgs.map((m) => m.seq)), unread, external: false, my_state: "action" }];
			});
			return json({ threads: list.sort((a, b) => b.last_seq - a.last_seq) }); // newest first, as the server does
		}
		if (path.startsWith("/api/threads/")) {
			const t = threads[path.slice("/api/threads/".length)];
			if (!t) return res.writeHead(404).end();
			return json({ thread: { done: !!t.done, assignee: t.assignee, my_state: myState(t) }, messages: t.msgs });
		}
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.flushHeaders();
		conn = res;
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	mb.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	mb.close = () => (server.closeAllConnections(), server.close());
	return mb;
}

async function until(cond: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function opts(url: string, stateFile: string, extra: Partial<WakeOptions>): WakeOptions {
	return {
		url,
		identities: [{ agent: "a", token: "t" }],
		client: "test/0",
		stateFile,
		log: quiet,
		perAgent: 1,
		firstPollMs: 10,
		queueTimes: { urgentDelayMs: 50, softTimeoutMs: 60_000, recheckMs: 60_000 },
		trigger: async () => "ok",
		...extra,
	};
}
const stateFile = () => join(mkdtempSync(join(tmpdir(), "bd-")), "s.json");
const readState = (f: string) => JSON.parse(readFileSync(f, "utf8"));

/** An agent whose turns block until released; `done` replies to the thread and finishes the turn. */
function blockingAgent(mb: { reply(id: string): void }) {
	const started: string[] = [];
	const open = new Map<string, () => void>();
	const trigger = async (e: WakeEvent, signal: AbortSignal) => {
		started.push(e.thread_id);
		const { promise, resolve } = Promise.withResolvers<void>();
		open.set(e.thread_id, resolve);
		signal.addEventListener("abort", () => resolve());
		await promise;
		return "ok" as const;
	};
	const done = (id: string) => {
		mb.reply(id);
		open.get(id)?.();
		open.delete(id);
	};
	return { started, trigger, done };
}

test("perAgent: one turn at a time in arrival order; live events go first and may take one extra place", async () => {
	const mb = await mailbox({});
	for (const id of ["A", "B", "C"]) mb.send(id);
	const ag = blockingAgent(mb);
	const file = stateFile();
	const h = startWake(opts(mb.url, file, { trigger: ag.trigger }));
	await until(() => ag.started.length === 1 && mb.connected());
	await sleep(100);
	assert.deepEqual(ag.started, ["A"]);

	mb.event("U1"); // urgent: the extra place, while A runs
	await until(() => ag.started.length === 2);
	mb.event("U2"); // both places taken: waits, but ahead of B and C
	await sleep(150);
	assert.deepEqual(ag.started, ["A", "U1"]);

	ag.done("A");
	await until(() => ag.started.length === 3);
	assert.equal(ag.started[2], "U2");
	ag.done("U1");
	await sleep(100);
	assert.equal(ag.started.length, 3, "normal mail waits while an urgent turn holds the normal place");
	ag.done("U2");
	await until(() => ag.started.length === 4);
	ag.done("B");
	await until(() => ag.started.length === 5);
	ag.done("C");
	await until(() => readState(file).identities.a.queue.length === 0);
	await h.stop();
	mb.close();
	assert.deepEqual(ag.started, ["A", "U1", "U2", "B", "C"]);
});

test("perAgent: live events on one thread wake it once; mail answered by the running turn wakes nobody", async () => {
	const mb = await mailbox({});
	const file = stateFile();
	const ag = blockingAgent(mb);
	const got: WakeEvent[] = [];
	const h = startWake(opts(mb.url, file, { firstPollMs: 60_000, trigger: (e, s) => (got.push(e), ag.trigger(e, s)) }));
	await until(() => mb.connected());
	mb.event("T");
	mb.event("T");
	mb.event("T");
	await until(() => got.length === 1);
	assert.equal(got[0].seq, 3, "the newest event is the one delivered");
	mb.event("T"); // while the turn runs: queued behind it
	await sleep(150);
	ag.done("T"); // the turn read seq 4 too and replied
	await until(() => readState(file).identities.a.queue.length === 0);
	await h.stop();
	mb.close();
	assert.equal(got.length, 1);
	assert.equal(readState(file).identities.a.handled.T, 5, "up to its own reply");
});

test("perAgent: an event for mail older than our reply does not start a turn", async () => {
	const mb = await mailbox({});
	const got: string[] = [];
	const h = startWake(opts(mb.url, stateFile(), { firstPollMs: 60_000, trigger: async (e) => (got.push(e.thread_id), "ok") }));
	await until(() => mb.connected());
	mb.event("T"); // queued for urgentDelayMs …
	mb.reply("T"); // … and answered elsewhere meanwhile
	await sleep(250);
	await h.stop();
	mb.close();
	assert.deepEqual(got, []);
});

test("perAgent: a turn past softTimeoutMs keeps running but lets the next one start", async () => {
	const mb = await mailbox({});
	mb.send("A");
	mb.send("B");
	const ag = blockingAgent(mb);
	const h = startWake(opts(mb.url, stateFile(), { queueTimes: { softTimeoutMs: 100 }, trigger: ag.trigger }));
	await until(() => ag.started.length === 1);
	const t0 = Date.now();
	await until(() => ag.started.length === 2);
	assert.ok(Date.now() - t0 >= 80);
	await h.stop();
	mb.close();
	assert.deepEqual(ag.started, ["A", "B"]);
});

test("perAgent: a turn that marks the thread seen needs no recheck and is not listed unanswered", async () => {
	const threads: Record<string, FakeThread> = {};
	const mb = await mailbox(threads);
	const seq = mb.send("T");
	const file = stateFile();
	const got: WakeEvent[] = [];
	const h = startWake(
		opts(mb.url, file, {
			pollMinutes: 0.0005,
			queueTimes: { recheckMs: 100 },
			trigger: async (e) => (got.push(e), (threads.T.seen = seq), "ok" as const),
		}),
	);
	await until(() => got.length === 1);
	await sleep(400);
	await h.stop();
	mb.close();
	assert.equal(got.length, 1);
	const s = readState(file).identities.a;
	assert.equal(s.unanswered?.T, undefined);
	assert.deepEqual(s.queue, []);
});

test("perAgent: a turn with no reply is woken once more, then listed unanswered and left alone", async () => {
	const mb = await mailbox({});
	const seq = mb.send("T");
	const file = stateFile();
	const got: WakeEvent[] = [];
	const h = startWake(
		opts(mb.url, file, { pollMinutes: 0.0005, queueTimes: { recheckMs: 100 }, trigger: async (e) => (got.push(e), "ok") }),
	);
	await until(() => got.length === 2);
	const polls = mb.polls;
	await until(() => mb.polls >= polls + 5);
	await sleep(150);
	await h.stop();
	mb.close();
	assert.equal(got.length, 2);
	const s = readState(file).identities.a;
	assert.equal(s.handled.T, seq);
	assert.equal(s.unanswered.T.seq, seq);
	assert.deepEqual(s.queue, []);
});

test("perAgent: mail the agent is only cc'd on wakes it neither live nor on a scheduled check", async () => {
	const mb = await mailbox({ C: { msgs: [{ seq: 1, folder: "inbox", cc: true }] } });
	const file = stateFile();
	const got: string[] = [];
	const h = startWake(opts(mb.url, file, { pollMinutes: 0.0005, trigger: async (e) => (got.push(e.thread_id), "ok") }));
	await until(() => mb.connected());
	mb.event("L", true); // urgent, but only cc
	await until(() => mb.polls >= 3 && readState(file).identities.a.queue.length === 0); // the live one was checked and dropped
	await h.stop();
	mb.close();
	assert.deepEqual(got, []);
});

test("perAgent: new mail replaces a pending recheck; a reply clears it", async () => {
	const mb = await mailbox({});
	mb.send("T");
	const file = stateFile();
	let n = 0;
	const h = startWake(
		opts(mb.url, file, {
			pollMinutes: 0.0005,
			trigger: async (e) => {
				if (++n === 2) mb.reply(e.thread_id); // first turn: nothing; second: replies
				return "ok";
			},
		}),
	);
	await until(() => n === 1 && readState(file).identities.a.queue[0]?.recheck === true);
	mb.send("T"); // not urgent: found by the next scheduled check
	await until(() => n === 2);
	await until(() => readState(file).identities.a.queue.length === 0);
	await h.stop();
	mb.close();
	assert.equal(readState(file).identities.a.unanswered, undefined);
});

test("perAgent: after a restart handled mail is not woken again, read mail is taken as handled, running turns are not rerun", async () => {
	const mb = await mailbox({ OLD: { msgs: [{ seq: 100, folder: "inbox", read: true }] } });
	mb.send("T");
	const file = stateFile();
	const got: string[] = [];
	const trigger = async (e: WakeEvent) => (got.push(e.thread_id), mb.reply(e.thread_id), "ok" as const);
	let h = startWake(opts(mb.url, file, { pollMinutes: 0.0005, trigger }));
	await until(() => got.length === 1);
	await until(() => mb.polls >= 3);
	await h.stop();
	assert.deepEqual(got, ["T"]);
	const s = readState(file);
	assert.equal(s.identities.a.handled.OLD, 100);

	// A turn that was running when the process died.
	mb.send("RUN");
	s.identities.a.queue.push({ event: { id: 9, type: "message.created", agent: "a", thread_id: "RUN", seq: 1, external: false }, attempts: 0, nextAt: 0, running: true });
	s.identities.a.handled.RUN = mb.send("RUN"); // its turn had in fact finished
	writeFileSync(file, JSON.stringify(s));
	const polls = mb.polls;
	h = startWake(opts(mb.url, file, { pollMinutes: 0.0005, trigger }));
	await until(() => mb.polls >= polls + 4);
	await h.stop();
	mb.close();
	assert.deepEqual(got, ["T"]);
	assert.deepEqual(readState(file).identities.a.queue, []);
});

test("perAgentHuman: human events run in their own pool, ahead of and not blocked by normal turns", async () => {
	const mb = await mailbox({});
	mb.send("N1");
	mb.send("N2");
	const ag = blockingAgent(mb);
	const h = startWake(opts(mb.url, stateFile(), { trigger: ag.trigger, perAgentHuman: 2, maxConcurrent: Infinity }));
	await until(() => ag.started.length === 1 && mb.connected());
	assert.deepEqual(ag.started, ["N1"]); // perAgent 1: N2 waits

	mb.event("H1", false, true);
	mb.event("H2", false, true);
	await until(() => ag.started.length === 3);
	assert.deepEqual(ag.started.slice(1).sort(), ["H1", "H2"]); // both run beside N1, ahead of N2

	mb.event("H3", false, true); // pool of 2 is full
	await sleep(150);
	assert.deepEqual(ag.started.slice(1).sort(), ["H1", "H2"]);
	ag.done("H1");
	await until(() => ag.started.includes("H3"));
	assert.ok(!ag.started.includes("N2")); // human turns never freed a normal place

	ag.done("N1");
	await until(() => ag.started.includes("N2"));
	for (const id of ["H2", "H3", "N2"]) ag.done(id);
	await h.stop();
	mb.close();
});

test("perAgentHuman 0: the human flag is ignored", async () => {
	const mb = await mailbox({});
	mb.send("N1");
	const ag = blockingAgent(mb);
	const h = startWake(opts(mb.url, stateFile(), { trigger: ag.trigger }));
	await until(() => ag.started.length === 1 && mb.connected());
	mb.event("H1", false, true); // urgent's extra place, as without the flag
	await until(() => ag.started.length === 2);
	mb.event("H2", false, true); // no third place
	await sleep(150);
	assert.deepEqual(ag.started, ["N1", "H1"]);
	ag.done("N1");
	ag.done("H1");
	await until(() => ag.started.includes("H2"));
	ag.done("H2");
	await h.stop();
	mb.close();
});

test("SLA event: a turn even when the thread waits on others; a waiting mail wake is not replaced", async () => {
	const mb = await mailbox({ T: { msgs: [{ seq: 1, folder: "sent" }] } }); // the agent waits on others: a mail wake would not run
	const seen: string[] = [];
	const h = startWake(opts(mb.url, stateFile(), { perAgentHuman: 1, trigger: async (e) => (seen.push(e.type), "ok") }));
	await until(() => mb.connected());
	mb.sla("T", "thread.sla_late", 901);
	await until(() => seen.length === 1);
	assert.deepEqual(seen, ["thread.sla_late"]);
	await h.stop();
	mb.close();

	const mb2 = await mailbox({});
	const ag = blockingAgent(mb2);
	const types: string[] = [];
	const h2 = startWake(opts(mb2.url, stateFile(), { maxConcurrent: Infinity, trigger: async (e, s) => (types.push(e.type), e.thread_id === "T3" ? "ok" : ag.trigger(e, s)) }));
	await until(() => mb2.connected());
	mb2.event("B"); // starts and blocks
	await until(() => types.length === 1);
	mb2.event("T2"); // urgent: the extra place
	await until(() => types.length === 2);
	mb2.event("T3"); // both places taken: waits
	await sleep(100);
	mb2.sla("T3", "thread.sla_warn", 902); // must queue beside T3's mail wake, not replace it
	await sleep(100);
	ag.done("B");
	ag.done("T2");
	await until(() => types.includes("thread.sla_warn") && types.filter((t) => t === "message.created").length === 3);
	await h2.stop();
	mb2.close();
});
