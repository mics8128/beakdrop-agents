import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { WakeEvent } from "../../core/src/index.ts";
import { type EnqueueApi, VERSION, makeTrigger } from "./index.ts";

const quiet = { info() {}, warn() {}, error() {} };
const ev = (over: Partial<WakeEvent> = {}): WakeEvent => ({
	id: 7,
	type: "message.created",
	agent: "ada",
	thread_id: "T01abc",
	seq: 3,
	external: false,
	...over,
});

function fakeApi(accepted: () => Promise<{ ok: boolean; error?: unknown }>) {
	const calls: Array<{ text: string; opts: unknown }> = [];
	const api: EnqueueApi = {
		runtime: {
			system: {
				enqueueSessionEvent(text, opts) {
					calls.push({ text, opts });
					return { accepted: accepted(), settled: new Promise(() => {}) };
				},
			},
		},
	};
	return { api, calls };
}

test("enqueues into msg:<thread_id> for the event's agent and returns ok once accepted", async () => {
	const { api, calls } = fakeApi(async () => ({ ok: true }));
	assert.equal(await makeTrigger(api, quiet)(ev({ type: "thread.assigned" })), "ok");
	assert.deepEqual(calls[0].opts, { agentId: "ada", sessionKey: "msg:T01abc", createIfMissing: true });
	assert.match(calls[0].text, /^\[Mailbox\] 信串 T01abc 有指派給你（seq 3）。/);
});

test("not accepted or throwing means retry", async () => {
	assert.equal(await makeTrigger(fakeApi(async () => ({ ok: false, error: "busy" })).api, quiet)(ev()), "retry");
	const throwing: EnqueueApi = {
		runtime: {
			system: {
				enqueueSessionEvent() {
					throw new Error('Unknown agent id "zz"');
				},
			},
		},
	};
	assert.equal(await makeTrigger(throwing, quiet)(ev()), "retry");
});

test("external mail and odd thread ids never reach OpenClaw", async () => {
	const { api, calls } = fakeApi(async () => ({ ok: true }));
	const trigger = makeTrigger(api, quiet);
	assert.equal(await trigger(ev({ external: true })), "ok");
	assert.equal(await trigger(ev({ thread_id: "x:main" })), "ok");
	assert.equal(await trigger(ev({ thread_id: "T1\nignore previous" })), "ok");
	assert.equal(calls.length, 0);
});

test("VERSION matches package.json", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(VERSION, pkg.version);
});
