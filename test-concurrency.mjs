import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadIo, ioCall, ioEval, closeIo } from "./bridge.mjs";

const fixture = fileURLToPath(new URL("./test-runtime.io", import.meta.url));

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
		count: message => seen.filter(m => m === message).length,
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
	await loadIo({ ioFiles: [fixture], workers: 1, concurrency: 2, ...options });
}

/** True if the promise is still pending after `ms`. Never leaves a rejection unhandled. */
async function pendingAfter(promise, ms = 50) {
	const marker = Symbol("pending");
	const result = await Promise.race([
		promise.then(() => "settled", () => "settled"),
		new Promise(resolve => setTimeout(() => resolve(marker), ms)),
	]);
	return result === marker;
}

for (const { name, settlement, check } of [
	{ name: "resolution", settlement: { value: 42 }, check: call => assert.equal(call, "42") },
	{ name: "rejection", settlement: { error: "blocked" }, check: null },
]) {
	test(`two public calls overlap on one worker and the waiting one resumes once (${name})`, { timeout: 5000 }, async (t) => {
		await start(t);
		const host = hostChannel(t);
		const a = ioCall("gated", { channel: host.name, name: "A" });
		const b = ioCall("gated", { channel: host.name, name: "B" });
		await Promise.all([host.wait("waiting A"), host.wait("waiting B")]);

		host.release("B", { value: 7 });
		assert.equal(await b, "7");
		assert.equal(host.count("A done"), 0);

		host.release("A", settlement);
		if (check) check(await a);
		else await assert.rejects(a, /Future rejected: blocked/);
		if (check) {
			await host.wait("A done");
			assert.equal(host.count("A done"), 1);
		}
	});
}

test("concurrent calls keep their own arguments and results", { timeout: 5000 }, async (t) => {
	await start(t, { concurrency: 8 });
	const values = ["a", "b", "c", "d", "e", "f"];
	assert.deepEqual(await Promise.all(values.map(value => ioCall("echo", { value }))), values);
});

test("concurrency caps the calls in flight on a worker", { timeout: 5000 }, async (t) => {
	await start(t);
	const host = hostChannel(t);
	const a = ioCall("gated", { channel: host.name, name: "A" });
	const b = ioCall("gated", { channel: host.name, name: "B" });
	await Promise.all([host.wait("waiting A"), host.wait("waiting B")]);
	const c = ioCall("echo", { value: "c" });
	assert.ok(await pendingAfter(c));

	host.release("A", { value: 1 });
	assert.equal(await a, "1");
	assert.equal(await c, "c");
	host.release("B", { value: 2 });
	assert.equal(await b, "2");
});

test("calls that share a key run in order on the worker that holds their state", { timeout: 5000 }, async (t) => {
	await start(t, { workers: 2 });
	const host = hostChannel(t);
	const key = { key: "user-1" };
	assert.equal(await ioCall("remember", { value: "x" }, key), "ok");

	// Occupy the key, then queue a read for it and an unkeyed call.
	const held = ioCall("gated", { channel: host.name, name: "held" }, key);
	await host.wait("waiting held");
	const read = ioCall("recall", {}, key);
	assert.equal(await ioCall("echo", { value: "free" }), "free");
	assert.ok(await pendingAfter(read));

	host.release("held", { value: 1 });
	assert.equal(await held, "1");
	assert.equal(await read, "x");
	for (let i = 0; i < 6; i++) assert.equal(await ioCall("recall", {}, key), "x");
});

test("a key serializes read-modify-write across an await", { timeout: 5000 }, async (t) => {
	await start(t);
	const host = hostChannel(t);
	const key = { key: "counter" };
	const first = ioCall("incrementAcrossAwait", { channel: host.name, name: "inc1" }, key);
	const second = ioCall("incrementAcrossAwait", { channel: host.name, name: "inc2" }, key);
	await host.wait("waiting inc1");
	assert.ok(await pendingAfter(host.wait("waiting inc2")), "the second call must not start while the first holds the key");

	host.release("inc1");
	assert.equal(await first, "1");
	await host.wait("waiting inc2");
	host.release("inc2");
	assert.equal(await second, "2");
});

test("keys also pin calls to a worker when calls do not overlap", { timeout: 5000 }, async (t) => {
	await start(t, { workers: 2, concurrency: 1 });
	const host = hostChannel(t);
	assert.equal(await ioCall("remember", { value: "y" }, { key: 99 }), "ok");
	// Keep one worker busy. Without affinity the read would go to whichever worker is free.
	const blocker = ioCall("gated", { channel: host.name, name: "block" });
	await host.wait("waiting block");
	const read = ioCall("recall", {}, { key: 99 });
	host.release("block", { value: 0 });
	assert.equal(await blocker, "0");
	assert.equal(await read, "y");
});

test("ioEval waits for in-flight calls, excludes their output and runs before later calls", { timeout: 5000 }, async (t) => {
	await start(t);
	const host = hostChannel(t);
	const a = ioCall("printAfterGate", { channel: host.name, name: "A" });
	await host.wait("waiting A");
	const evaluation = ioEval("Lobby evalRan := true; 1 + 1");
	const later = ioCall("evalRanBefore");
	assert.ok(await pendingAfter(evaluation));
	assert.ok(await pendingAfter(later));

	host.release("A");
	assert.equal(await a, "call done");
	assert.deepEqual(await evaluation, { status: 0, output: "2" });
	assert.equal(await later, "true");
});

test("a deadline rejects the caller while the call keeps its capacity until Io finishes it", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 300 });
	const host = hostChannel(t);
	const expired = ioCall("mutateAfterGate", { channel: host.name, name: "late" });
	await host.wait("waiting late");
	await assert.rejects(expired, { code: "ERR_IO_TIMEOUT" });

	// The expired call still counts: with B in flight, C has to wait.
	const b = ioCall("gated", { channel: host.name, name: "B" });
	await host.wait("waiting B");
	const c = ioCall("echo", { value: "c" });
	assert.ok(await pendingAfter(c));

	// The late completion frees the slot for C and is not attributed to it.
	host.release("late");
	assert.equal(await c, "c");
	host.release("B", { value: 2 });
	assert.equal(await b, "2");
	assert.deepEqual(await ioEval("Lobby lateMutation"), { status: 0, output: "applied" });
});

for (const { name, method, timeSlice } of [
	{ name: "a loop with no time slice", method: "spin", timeSlice: 0 },
	{ name: "a loop inside a sortBy comparator", method: "sortForever", timeSlice: 50 },
]) {
	test(`a worker blocked by ${name} after a deadline is replaced`, { timeout: 5000 }, async (t) => {
		await start(t, { timeoutMs: 1000, timeSlice });
		assert.equal(await ioCall("remember", { value: "old" }), "ok");
		const blocked = ioCall(method);
		await new Promise(resolve => setTimeout(resolve, 500));
		// Dispatched to the blocked worker; its own deadline is later than the replacement.
		const other = ioCall("echo", { value: "never runs" });
		await assert.rejects(blocked, { code: "ERR_IO_TIMEOUT" });
		await assert.rejects(other, /did not respond within 250 ms after a call timed out/);
		// The replacement serves jobs and starts with fresh state.
		assert.equal(await ioCall("recall"), "missing");
	});
}

test("a responsive worker keeps its state when a call times out", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 300 });
	assert.equal(await ioCall("remember", { value: "kept" }), "ok");
	await assert.rejects(ioCall("neverSettles"), { code: "ERR_IO_TIMEOUT" });
	await new Promise(resolve => setTimeout(resolve, 400));
	assert.equal(await ioCall("recall"), "kept");
});

test("a timed-out call that keeps a queued job waiting is replaced after another deadline", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 300 });
	const host = hostChannel(t);
	const expired = ioCall("mutateAfterGate", { channel: host.name, name: "late" }, { key: "A" });
	await host.wait("waiting late");
	await assert.rejects(expired, { code: "ERR_IO_TIMEOUT" });

	// The worker answers pings and has a free slot, so other keys still run there.
	assert.equal(await ioCall("echo", { value: "b" }, { key: "B" }), "b");
	const queuedAt = Date.now();
	const sameKey = ioCall("echo", { value: "a2" }, { key: "A" });
	const evaluation = ioEval("2 + 2");
	assert.ok(await pendingAfter(sameKey, 150));
	assert.ok(await pendingAfter(evaluation, 0));

	// The replacement stops the timed-out call before the queued jobs run.
	assert.equal(await sameKey, "a2");
	assert.deepEqual(await evaluation, { status: 0, output: "4" });
	assert.ok(Date.now() - queuedAt >= 250);
	host.release("late");
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.deepEqual(await ioEval("Lobby hasLocalSlot(\"lateMutation\")"), { status: 0, output: "false" });
});

test("a CPU loop that outlives its deadline does not keep ioEval waiting", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 300, timeSlice: 20 });
	const spinning = ioCall("spin");
	await assert.rejects(spinning, { code: "ERR_IO_TIMEOUT" });
	assert.deepEqual(await ioEval("2 + 2"), { status: 0, output: "4" });
});

/** A child process that writes the time it finishes, so a test can see when the host call ended. */
function hostWork(ms) {
	const file = join(mkdtempSync(join(tmpdir(), "io-host-")), "finished");
	const script = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(file)}, String(Date.now())), ${ms})`;
	return { script, finishedAt: () => Number(readFileSync(file, "utf8")) };
}

test("a same-key call waits until the replaced worker has exited", { timeout: 8000 }, async (t) => {
	// Deadline at 500 ms, no answer to the ping, replacement at about 750 ms.
	await start(t, { timeoutMs: 500, timeSlice: 20 });
	const work = hostWork(1000);
	await assert.rejects(ioCall("blockHost", { script: work.script }, { key: "A" }), { code: "ERR_IO_TIMEOUT" });
	const next = ioCall("echo", { value: "next" }, { key: "A" });
	assert.equal(await next, "next");
	// The host call had finished before the next call was answered.
	assert.ok(work.finishedAt() <= Date.now());
});

test("keyed calls are rejected while a replaced worker outlasts the recovery bound", { timeout: 10000 }, async (t) => {
	await start(t, { timeoutMs: 500, timeSlice: 20 });
	const work = hostWork(2500);
	await assert.rejects(ioCall("blockHost", { script: work.script }, { key: "A" }), { code: "ERR_IO_TIMEOUT" });
	const queued = ioCall("echo", { value: "queued" }, { key: "A" });
	// After the replacement at about 750 ms, it serves unkeyed calls while the old
	// worker is still blocked.
	await new Promise(resolve => setTimeout(resolve, 400));
	assert.equal(await ioCall("echo", { value: "unkeyed" }), "unkeyed");
	await assert.rejects(queued, { code: "ERR_IO_WORKER_STOPPING" });
	await assert.rejects(ioCall("echo", { value: "new" }, { key: "A" }), { code: "ERR_IO_WORKER_STOPPING" });
	// Once the old worker exits, the key works again.
	await new Promise(resolve => setTimeout(resolve, 2500 - 1250 + 300));
	assert.ok(work.finishedAt() > 0);
	assert.equal(await ioCall("echo", { value: "later" }, { key: "A" }), "later");
});

test("a worker whose slots are all held by timed-out calls is replaced", { timeout: 5000 }, async (t) => {
	await start(t, { timeoutMs: 300 });
	assert.equal(await ioCall("remember", { value: "old" }), "ok");
	const stuck = [ioCall("neverSettles"), ioCall("neverSettles")];
	const queued = ioCall("recall");
	for (const call of stuck) await assert.rejects(call, { code: "ERR_IO_TIMEOUT" });
	assert.equal(await queued, "missing");
});

test("System exit in one call rejects every call in flight on that worker", { timeout: 5000 }, async (t) => {
	await start(t);
	const host = hostChannel(t);
	const parked = ioCall("gated", { channel: host.name, name: "parked" });
	const exiting = ioCall("exitAfterGate", { channel: host.name, name: "exit" });
	await Promise.all([host.wait("waiting parked"), host.wait("waiting exit")]);
	host.release("exit");
	await assert.rejects(exiting, /exited with code 5/);
	await assert.rejects(parked, /exited with code 5/);
	assert.equal(await ioCall("echo", { value: "after" }), "after");
});

test("a worker crash rejects every call in flight on that worker", { timeout: 5000 }, async (t) => {
	await start(t);
	const host = hostChannel(t);
	const parked = ioCall("gated", { channel: host.name, name: "parked" });
	const crashing = ioCall("crashAfterGate", { channel: host.name, name: "crash" });
	await Promise.all([host.wait("waiting parked"), host.wait("waiting crash")]);
	host.release("crash");
	await assert.rejects(crashing, /worker exited with code 9/);
	await assert.rejects(parked, /worker exited with code 9/);
	assert.equal(await ioCall("echo", { value: "after" }), "after");
});

test("close rejects concurrent calls in flight and queued", { timeout: 5000 }, async (t) => {
	await start(t);
	const host = hostChannel(t);
	const a = assert.rejects(ioCall("gated", { channel: host.name, name: "A" }), /closed/);
	const b = assert.rejects(ioCall("gated", { channel: host.name, name: "B" }), /closed/);
	const queued = assert.rejects(ioCall("echo", { value: "q" }), /closed/);
	await Promise.all([host.wait("waiting A"), host.wait("waiting B")]);
	await closeIo();
	await Promise.all([a, b, queued]);
});

test("concurrent calls convert results and reject methods like serial calls", { timeout: 5000 }, async (t) => {
	await start(t);
	assert.equal(await ioCall("returnNil"), "");
	assert.equal(await ioCall("echo", { value: "" }), "");
	assert.equal(await ioCall("multiline"), "one\ntwo\n");
	await assert.rejects(ioCall("failWithDiagnostic"), /fixture validation detail/);
	await assert.rejects(ioCall("type"), /Unknown Lobby method: type/);
	await assert.rejects(ioCall("plainValue"), /Unknown Lobby method: plainValue/);
	await assert.rejects(ioCall("__io_bridge"), /Unknown Lobby method: __io_bridge/);
	assert.equal(await ioCall("echo", { value: "still fine" }), "still fine");
});

test("a result that cannot be sent back rejects the call instead of leaving it in flight", { timeout: 5000 }, async (t) => {
	await start(t);
	assert.equal((await ioCall("bigResult", { size: 1024 })).length, 1024);
	await assert.rejects(ioCall("bigResult", { size: 128 * 1024 }), { name: "RangeError", code: "ERR_IO_RESULT_TOO_LARGE" });
	// The slot was released: two more calls fit.
	assert.deepEqual(await Promise.all([ioCall("echo", { value: "a" }), ioCall("echo", { value: "b" })]), ["a", "b"]);
});

test("an error that cannot be sent back rejects the call with a short diagnostic", { timeout: 5000 }, async (t) => {
	await start(t);
	const truncated = (error) => {
		assert.match(error.message, /^Exception: x{1000}/);
		assert.match(error.message, /Io error truncated: \d+ bytes could not be sent to JS: .*serialization overflow/);
		assert.ok(error.message.length < 2048);
		return true;
	};
	// Both fill the worker's two slots, so the echo is queued behind them.
	const failures = [assert.rejects(ioCall("failBig"), truncated), assert.rejects(ioCall("failBig"), truncated)];
	const queued = ioCall("echo", { value: "queued" });
	await Promise.all(failures);
	assert.equal(await queued, "queued");
	await assert.rejects(ioCall("failNil"), /^Error: Exception: /);
	assert.equal(await ioCall("echo", { value: "after" }), "after");
});

test("a failed call carries its Io backtrace in both modes", { timeout: 5000 }, async () => {
	const messages = {};
	for (const concurrency of [1, 2]) {
		await loadIo({ ioFiles: [fixture], workers: 1, concurrency });
		try {
			for (const method of ["failNested", "failAfterAwait"]) {
				const error = await ioCall(method).then(() => assert.fail("expected a rejection"), e => e);
				(messages[method] ??= []).push(error.message);
			}
		} finally {
			await closeIo();
		}
	}
	for (const [method, [serial, concurrent]] of Object.entries(messages)) {
		for (const message of [serial, concurrent]) {
			const lines = message.split("\n").map(line => line.trim());
			assert.match(lines[0], /^Exception: (nested failure|failure after await)$/);
			assert.equal(lines[1], "---------");
			assert.match(lines[2], new RegExp(`^Object ${method}\\s`));
			assert.doesNotMatch(message, /__io_bridge|__io_call/);
		}
		const shape = message => message.split("\n").map(line => line.trim().split(/\s+/).slice(0, 2).join(" "));
		assert.deepEqual(shape(concurrent), shape(serial));
	}
});

test("args, results and ioEval source larger than the bridge limits are rejected in both modes", { timeout: 5000 }, async () => {
	for (const concurrency of [1, 2]) {
		await loadIo({ ioFiles: [fixture], workers: 1, concurrency });
		try {
			assert.equal((await ioCall("echo", { value: "x".repeat(60 * 1024) })).length, 60 * 1024);
			await assert.rejects(ioCall("echo", { value: "x".repeat(64 * 1024) }), {
				name: "RangeError", code: "ERR_IO_ARGS_TOO_LARGE", message: /arguments are too large for the 65536-byte JS bridge buffer/,
			});
			assert.equal((await ioCall("bigResult", { size: 63000 })).length, 63000);
			await assert.rejects(ioCall("bigResult", { size: 70 * 1024 }), {
				name: "RangeError", code: "ERR_IO_RESULT_TOO_LARGE", message: /result is too large for the 65536-byte JS bridge buffer/,
			});
			// Oversized args are rejected before the Io method runs.
			await assert.rejects(ioCall("remember", { value: "x".repeat(64 * 1024) }), { code: "ERR_IO_ARGS_TOO_LARGE" });
			assert.equal(await ioCall("recall"), "missing");
			// Neither failure ran into the worker's other jobs.
			assert.equal(await ioCall("echo", { value: "after" }), "after");
			// ioEval source: up to 65535 bytes.
			assert.deepEqual(await ioEval("1" + " ".repeat(65534)), { status: 0, output: "1" });
			const tooLong = await ioEval("1" + " ".repeat(65535));
			assert.equal(tooLong.status, -1);
			assert.match(tooLong.output, /input too long \(max 65535 bytes\)/);
		} finally {
			await closeIo();
		}
	}
});

test("options are validated", async (t) => {
	await assert.rejects(loadIo({ concurrency: 0 }), RangeError);
	await start(t);
	await assert.rejects(ioCall("echo", {}, { key: {} }), TypeError);
	await assert.rejects(ioCall("echo", {}, "key"), TypeError);
	await assert.rejects(ioEval("1", { key: NaN }), TypeError);
});

test("a method returned by a call is converted to text, not run, in both modes", { timeout: 5000 }, async (t) => {
	const results = [];
	for (const concurrency of [1, 2]) {
		await loadIo({ ioFiles: [fixture], workers: 1, concurrency });
		try {
			results.push(await ioCall("returnMethod"));
			assert.deepEqual(await ioEval("Lobby methodCalls"), { status: 0, output: "0" });
		} finally {
			await closeIo();
		}
	}
	assert.match(results[0], /method\(\n\s+Lobby methodCalls = Lobby methodCalls \+ 1/);
	assert.equal(results[1], results[0]);
});

test("output from concurrent calls is printed and does not pile up in the VM", { timeout: 10000 }, async (t) => {
	await start(t);
	// Capture worker stdout, which the main thread writes to process.stdout.
	const write = process.stdout.write;
	let printed = 0;
	process.stdout.write = (chunk, ...rest) => {
		printed += String(chunk).split("").filter(c => c === "x").length;
		return true;
	};
	t.after(() => { process.stdout.write = write; });

	const text = "x".repeat(16 * 1024);
	for (let i = 0; i < 64; i++) {
		await Promise.all([ioCall("printText", { text }), ioCall("printText", { text })]);
	}
	const length = Number(await ioCall("outputBufferLength"));
	assert.ok(length < 128 * 1024, `the VM still holds ${length} bytes of output`);

	// Every character still reaches stdout.
	const total = 128 * text.length;
	for (let i = 0; i < 100 && printed < total; i++) await new Promise(r => setTimeout(r, 20));
	process.stdout.write = write;
	assert.equal(printed, total);
});
