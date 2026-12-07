/**
 * Integration tests: JS Promise → IoFuture → actor chain
 *
 * Each test calls a Lobby method defined in test-future.io by name.
 * The last expression value of each method is captured as "==> value"
 * and compared against the expected string.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadIo, ioEval, closeIo } from "./bridge.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WASM = "/opt/io/browser/io_browser.wasm";
const PASS = "\x1b[32mPASS\x1b[0m";
const FAIL = "\x1b[31mFAIL\x1b[0m";

async function test(label, methodName, expected) {
	const result = await ioEval(methodName);
	const actual = result.output.trim().replace(/^==> /, "");
	const ok = actual === expected;
	console.log(`${ok ? PASS : FAIL} ${label}`);
	if (!ok) {
		console.log(`     expected: ${JSON.stringify(expected)}`);
		console.log(`     actual:   ${JSON.stringify(actual)}`);
		console.log(`     status:   ${result.status}`);
	}
}

await loadIo(WASM);
console.log("Io VM loaded.\n");

// Load all test methods into the Io VM
const testIo = readFileSync(join(__dirname, "test-future.io"), "utf8");
const { status, output } = await ioEval(testIo);
if (status !== 0) {
	console.error("Failed to load test-future.io:", output);
	process.exit(1);
}
console.log("test-future.io loaded.\n");

await test("pure Io FutureProxy (@actor) — f println",                              "test_pureFutureProxy",       "42");
await test("JS Promise.resolve(string) → result await println",                    "test_promiseResolveString",  "hello from promise");
await test("JS Promise.resolve(list) → result await size println",                 "test_promiseResolveListSize","3");
await test("[core] domain @handler → JS Promise.resolve → result propagation",    "test_actorJsPromiseChain",   "handled: hello");
await test("[core] delayed Promise (setTimeout 10ms) → actor chain",               "test_delayedPromise",        "42");
await test("JS Promise.reject → try/catch → extract e.error",                     "test_promiseReject",         "caught: Future rejected: async boom");
await test("[core] actor @ + JS Promise.reject → handled internally → error marker", "test_actorReject",        "ERR:Future rejected: actor failed");

console.log("\nDone.");

await closeIo();