import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadIo, ioEval, closeIo } from "./bridge.mjs";

const cases = {
	test_pureFutureProxy: "42",
	test_promiseResolveString: "hello from promise",
	test_promiseResolveListSize: "3",
	test_actorJsPromiseChain: "handled: hello",
	test_delayedPromise: "42",
	test_promiseReject: "caught: Future rejected: async boom",
	test_actorReject: "ERR:Future rejected: actor failed",
};

test("existing future cases pass through the public API", async (t) => {
	await loadIo({ workers: 2, ioFiles: [fileURLToPath(new URL("./test-future.io", import.meta.url))] });
	t.after(closeIo);
	for (const [method, output] of Object.entries(cases)) {
		await t.test(method, async () => {
			assert.deepEqual(await ioEval(method), { status: 0, output });
		});
	}
});
