import assert from "node:assert/strict";
import { test } from "node:test";
import { DIRECTORY_MD } from "./directory.fixture.ts";
import { parseDirectory } from "./directory.ts";
import { waitFacts } from "./matter.ts";

test("waitFacts: person outside the group, foreign session; matching waits give none; never throws", () => {
	const dir = parseDirectory(DIRECTORY_MD);
	const env = { url: "u", token: "t", sessions: new Set(["agent:a:line:group:c1"]) };
	const facts = waitFacts(
		[
			{ who: "bob", where: "session:agent:a:line:group:c1" },
			{ who: "Ann", where: "session:agent:a:line:group:c1" },
			{ who: "ada", where: "msg:abc" },
			{ who: "其他:Acme", where: "email:a@b.c" },
			{ who: "Ann", where: "session:agent:other:x" },
		],
		env,
		dir,
	);
	assert.equal(facts.length, 2);
	assert.match(facts[0], /Bob 不在「Shop」群.*他在：Ops/);
	assert.match(facts[1], /session:agent:other:x 不在本部門的對話清單/);
	assert.deepEqual(waitFacts([{ who: "bob", where: "session:agent:a:line:group:c1" }], env), [], "no directory: no group facts");
	assert.deepEqual(waitFacts(undefined, env, dir), []);
});
