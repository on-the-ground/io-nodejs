import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadIo, ioCall, ioEval, closeIo } from "./bridge.mjs";

const fixture = fileURLToPath(new URL("./test-runtime.io", import.meta.url));
const bundledWasm = createRequire(import.meta.url).resolve("@iolanguage/io/io_browser.wasm");
const runChild = promisify(execFile);

function hostChannel(t) {
	const name = randomUUID();
	const channel = new BroadcastChannel(name);
	const seen = [];
	const listeners = new Map();
	channel.onmessage = ({ data }) => {
		seen.push(data);
		listeners.get(data)?.();
	};
	t.after(() => channel.close());

	return {
		name,
		seen,
		wait(message) {
			if (seen.includes(message)) return Promise.resolve();
			return new Promise(resolve => listeners.set(message, resolve));
		},
		release(gate, result = {}) {
			channel.postMessage({ release: gate, ...result });
		},
	};
}

async function start(t, options) {
	t.after(closeIo);
	await loadIo({ ioFiles: [fixture], workers: 1, ...options });
}

for (const { name, settlement, result } of [
	{ name: "resolution", settlement: { value: 42 }, result: "42|7" },
	{ name: "rejection", settlement: { error: "blocked" }, result: "Future rejected: blocked|7" },
]) {
	test(`one worker advances another actor during a JS Promise wait (${name})`, { timeout: 5000 }, async (t) => {
		await start(t);
		const host = hostChannel(t);
		const call = ioCall("schedulerProbe", { channel: host.name });
		await Promise.all([host.wait("waiting A"), host.wait("waiting B")]);

		host.release("B");
		await host.wait("B completed");
		assert.ok(!host.seen.includes("A resumed"));
		host.release("A", settlement);
		assert.equal(await call, result);
		await host.wait("A resumed");
		assert.equal(host.seen.filter(message => message === "A resumed").length, 1);
	});
}

test("ioCall returns text independently of its stdout and detached stdout", { timeout: 5000 }, async (t) => {
	await start(t);
	assert.equal(await ioCall("returnNil"), "");
	assert.equal(await ioCall("logAndReturn", { value: "" }), "");
	assert.equal(await ioCall("logAndReturn", new Map([["value", "one\ntwo\n"]])), "one\ntwo\n");

	const host = hostChannel(t);
	assert.equal(await ioCall("leaveDetached", { channel: host.name }), "first result");
	await host.wait("waiting detached");
	const next = ioCall("awaitNext", { channel: host.name });
	await host.wait("waiting next");
	host.release("detached");
	await host.wait("detached printed");
	host.release("next");
	assert.equal(await next, "7");
});

test("failed ioCall sends exception details only to its caller", { timeout: 5000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "io-output-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const entry = join(dir, "output.mjs");
	await writeFile(entry, `
        import assert from "node:assert/strict";
        import { loadIo, ioCall, closeIo } from ${JSON.stringify(new URL("./bridge.mjs", import.meta.url).href)};
        await loadIo({workers: 1, ioFiles: [${JSON.stringify(fixture)}]});
        try {
            await assert.rejects(ioCall("failWithDiagnostic"), /fixture validation detail/);
            assert.equal(await ioCall("logAndReturn", {value: "value"}), "value");
        } finally { await closeIo(); }
    `);
	const { stdout, stderr } = await runChild(process.execPath, [entry], { timeout: 3000 });
	assert.equal(stdout, "own log\n");
	assert.equal(stderr, "");
});

test("ioCall rejects inherited methods and non-method slots without damaging the worker", { timeout: 5000 }, async (t) => {
	await start(t);
	await assert.rejects(ioCall("type"), /Unknown Lobby method: type/);
	await assert.rejects(ioCall("removeAllSlots"), /Unknown Lobby method: removeAllSlots/);
	await assert.rejects(ioCall("plainValue"), /Unknown Lobby method: plainValue/);
	await assert.rejects(ioCall("returnNil", null), /args must be an object or Map/);
	assert.equal(await ioCall("returnNil"), "");
});

test("structured args and JS thenables cross the bridge", { timeout: 5000 }, async (t) => {
	await start(t);
	assert.equal(await ioCall("serializedArgs", new Map([
		["items", new Set([1, 2])],
		["metadata", { label: "nested" }],
	])), "2|nested|42");
});

test("timeSlice gives the worker's JS timer a turn", { timeout: 5000 }, async (t) => {
	await start(t, { timeSlice: 10 });
	assert.ok(Number(await ioCall("tickDuringEval")) > 0);
});

test("an expired foreground await rejects and the same VM serves the next job", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 200 });
	await ioEval("Lobby retained := 42");
	await assert.rejects(ioCall("neverSettles"), { code: "ERR_IO_TIMEOUT" });
	assert.deepEqual(await ioEval("Lobby retained"), { status: 0, output: "42" });
});

test("a foreground timeout leaves detached work alive in the reused VM", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 300 });
	const host = hostChannel(t);
	const expired = assert.rejects(ioCall("timeoutWithDetached", { channel: host.name }), { code: "ERR_IO_TIMEOUT" });
	await host.wait("waiting detached");
	await expired;
	assert.deepEqual(await ioEval("Lobby detachedCount"), { status: 0, output: "0" });
	host.release("detached");
	await host.wait("detached printed");
	assert.deepEqual(await ioEval("Lobby detachedCount"), { status: 0, output: "1" });
});

test("time-sliced CPU work is interrupted and the same worker is reused", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 200, timeSlice: 10 });
	await ioEval("Lobby retained := 42");
	await assert.rejects(ioCall("spin"), { code: "ERR_IO_TIMEOUT" });
	assert.deepEqual(await ioEval("Lobby retained"), { status: 0, output: "42" });
});

test("a worker that cannot receive an interrupt is replaced after a timeout", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 200 });
	await ioEval("Lobby previousWorker := 42");
	await assert.rejects(ioCall("spin"), { code: "ERR_IO_TIMEOUT" });
	assert.deepEqual(await ioEval('Lobby hasSlot("previousWorker")'), { status: 0, output: "false" });
	assert.equal(await ioCall("returnNil"), "");
});

test("an Io VM exit rejects the call and replaces the worker", { timeout: 5000 }, async (t) => {
	await start(t);
	await ioEval("Lobby exitVm := method(args, System exit(7))");
	await assert.rejects(ioCall("exitVm"), /exit/i);
	assert.equal(await ioCall("returnNil"), "");
});

test("a job received by an already exited VM runs on a replacement worker", { timeout: 5000 }, async (t) => {
	await start(t);
	const host = hostChannel(t);
	assert.equal(await ioCall("exitDetached", { channel: host.name }), "first result");
	await host.wait("waiting exit");
	host.release("exit");
	await host.wait("detached exiting");
	assert.equal(await ioCall("returnNil"), "");
});

test("an unexpected worker exit rejects its in-flight job and resumes the queue", { timeout: 5000 }, async (t) => {
	await start(t);
	const exiting = assert.rejects(ioEval("JS process exit(7)"), /worker exited with code 7/i);
	const next = ioCall("returnNil");
	await exiting;
	assert.equal(await next, "");
});

test("close rejects running and queued jobs and reopening starts with a fresh queue", { timeout: 5000 }, async (t) => {
	await start(t);
	const running = assert.rejects(ioCall("neverSettles"), /closed/i);
	const queued = assert.rejects(ioEval("Lobby replayed := true"), /closed/i);
	await closeIo();
	await Promise.all([running, queued]);

	await loadIo();
	assert.deepEqual(await ioEval('Lobby hasSlot("replayed")'), { status: 0, output: "false" });
});

test("loadIo accepts an explicit WASM path", { timeout: 5000 }, async (t) => {
	t.after(closeIo);
	await loadIo(bundledWasm, { workers: 1 });
	assert.deepEqual(await ioEval("6 * 7"), { status: 0, output: "42" });
});

test("failed multi-worker loads release their workers", { timeout: 12000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "io-init-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const legacyWasm = join(dir, "legacy-abi.wasm");
	// Valid WASM module without the scheduler exports.
	await writeFile(legacyWasm, Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
	const workerFixture = join(dir, "fail-worker.io");
	const marker = JSON.stringify(join(dir, "first-worker"));
	const claimMarker = JSON.stringify(`return import("node:fs/promises").then(fs => fs.writeFile(${marker}, "", {flag: "wx"}))`);
	await writeFile(workerFixture, `
        e := try(jsfunction(${claimMarker}) call await)
        if(e, Exception raise("fixture worker failed"))
    `);
	const script = `
        import assert from "node:assert/strict";
        import { loadIo } from ${JSON.stringify(new URL("./bridge.mjs", import.meta.url).href)};
        const [wasmPath, ioFile, message] = process.argv.slice(2);
        await assert.rejects(
            loadIo(wasmPath || undefined, { workers: 2, ioFiles: ioFile ? [ioFile] : [] }),
            new RegExp(message),
        );
    `;
	const entry = join(dir, "failed-init.mjs");
	await writeFile(entry, script);
	const expectExit = (args) => runChild(process.execPath, [entry, ...args], { timeout: 3000 });
	await expectExit([legacyWasm, "", "Incompatible Io WASM"]);
	await expectExit([join(dir, "missing.wasm"), "", "ENOENT"]);
	await expectExit(["", workerFixture, "fixture worker failed"]);
});
