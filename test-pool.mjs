import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { IoPool, loadIo, ioCall, closeIo } from "./bridge.mjs";

async function ioFile(t, source) {
	const dir = await mkdtemp(join(tmpdir(), "io-pool-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "pool.io");
	await writeFile(file, source);
	return file;
}

async function load(t, options) {
	const pool = await IoPool.load(options);
	t.after(() => pool.dispose());
	return pool;
}

/** Collect what is written to process.stdout until the test ends. */
function captureStdout(t) {
	const write = process.stdout.write;
	const captured = { text: "" };
	process.stdout.write = (chunk, ...rest) => {
		captured.text += String(chunk);
		return true;
	};
	captured.restore = () => { process.stdout.write = write; };
	t.after(captured.restore);
	return captured;
}

async function until(condition, ms = 2000) {
	for (const start = Date.now(); !condition(); ) {
		if (Date.now() - start > ms) throw new Error("condition not met in time");
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

test("IoPool is created only by IoPool.load()", () => {
	assert.throws(() => new IoPool(), /Use IoPool.load\(\)/);
});

test("IoPool.load() validates its options", async () => {
	await assert.rejects(IoPool.load(null), /options must be an object/);
	await assert.rejects(IoPool.load({ wasm: 42 }), /wasm must be a filesystem path or a file: URL/);
	await assert.rejects(IoPool.load({ wasm: new URL("https://example.com/io.wasm") }), /file: URL/);
	await assert.rejects(IoPool.load({ workers: 0 }), /workers must be a positive integer/);
});

test("pools in one process have their own VMs, ioFiles and options", { timeout: 10000 }, async (t) => {
	const [first, second] = await Promise.all([
		load(t, { workers: 1, ioFiles: [await ioFile(t, 'Lobby who := method(args, "first")')] }),
		load(t, { workers: 1, concurrency: 2, ioFiles: [await ioFile(t, 'Lobby who := method(args, "second")')] }),
	]);
	assert.equal(await first.call("who"), "first");
	assert.equal(await second.call("who"), "second");

	assert.deepEqual(await first.eval('counter := 41; counter = counter + 1'), { status: 0, output: "42" });
	const unseen = await second.eval("counter");
	assert.equal(unseen.status, 1);
	assert.match(unseen.output, /counter/);
});

test("disposing one pool leaves the others working", { timeout: 10000 }, async (t) => {
	const kept = await load(t, { workers: 1 });
	const disposed = await IoPool.load({ workers: 1 });
	await disposed.dispose();
	await disposed.dispose();
	await assert.rejects(disposed.eval("1"), /Io worker pool is closed/);
	await assert.rejects(disposed.call("who"), /Io worker pool is closed/);
	assert.deepEqual(await kept.eval("1 + 1"), { status: 0, output: "2" });
});

test("the module-level functions use their own pool next to IoPool instances", { timeout: 10000 }, async (t) => {
	const pool = await load(t, { workers: 1, ioFiles: [await ioFile(t, 'Lobby who := method(args, "instance")')] });
	await loadIo({ workers: 1, ioFiles: [await ioFile(t, 'Lobby who := method(args, "default")')] });
	t.after(closeIo);
	assert.equal(await ioCall("who"), "default");
	assert.equal(await pool.call("who"), "instance");
	await closeIo();
	assert.equal(await pool.call("who"), "instance");
});

test("onOutput receives output printed after an eval instead of stdout", { timeout: 10000 }, async (t) => {
	const pool = await load(t, { workers: 1 });
	const stdout = captureStdout(t);
	const heard = [];
	const unsubscribe = pool.onOutput(text => heard.push(text));

	assert.deepEqual(await pool.eval('coroDoLater(wait(0.05); "tick" println); "started"'),
		{ status: 0, output: "started" });
	await until(() => heard.join("").includes("tick"));
	assert.equal(heard.join(""), "tick\n");

	unsubscribe();
	await pool.eval('coroDoLater(wait(0.05); "tock" println)');
	await until(() => stdout.text.includes("tock"));
	stdout.restore();
	assert.equal(heard.join(""), "tick\n");
	assert.equal(stdout.text, "tock\n");
});

test("output of a call reaches onOutput before the call resolves", { timeout: 10000 }, async (t) => {
	for (const concurrency of [1, 2]) {
		const pool = await load(t, {
			workers: 1, concurrency,
			ioFiles: [await ioFile(t, 'Lobby say := method(args, args at("text") println; "said")')],
		});
		let heard = "";
		pool.onOutput(text => { heard += text; });
		const other = await load(t, { workers: 1 });
		other.onOutput(() => assert.fail("another pool heard the output"));

		assert.equal(await pool.call("say", { text: `hello ${concurrency}` }), "said");
		assert.equal(heard, `hello ${concurrency}\n`);
	}
});

test("every listener hears the output, and a wasm file URL loads", { timeout: 10000 }, async (t) => {
	const require = createRequire(import.meta.url);
	const wasm = pathToFileURL(require.resolve("@iolanguage/io/io_browser.wasm"));
	const pool = await load(t, { workers: 1, wasm });
	const heard = [[], []];
	pool.onOutput(text => heard[0].push(text));
	pool.onOutput(text => heard[1].push(text));
	await pool.eval('coroDoLater(wait(0.02); "both" println)');
	await until(() => heard[1].length > 0);
	assert.deepEqual(heard, [["both\n"], ["both\n"]]);
	assert.throws(() => pool.onOutput("nope"), /listener must be a function/);
});

test("a listener that throws leaves other listeners, calls and pools working", { timeout: 10000 }, async (t) => {
	const warnings = [];
	const onWarning = warning => { if (warning.code === "ERR_IO_OUTPUT_LISTENER") warnings.push(warning); };
	process.on("warning", onWarning);
	t.after(() => process.off("warning", onWarning));

	const pool = await load(t, {
		workers: 1, ioFiles: [await ioFile(t, 'Lobby say := method(args, args at("text") println; "said")')],
	});
	const other = await load(t, { workers: 1 });
	const nullObject = Object.create(null);
	pool.onOutput(() => { throw new Error("listener failed"); });
	pool.onOutput(async () => { throw new Error("async listener failed"); });
	pool.onOutput(() => { throw nullObject; });
	pool.onOutput(() => ({ get then() { throw new Error("then getter failed"); } }));
	const heard = [];
	pool.onOutput(text => heard.push(text));

	assert.equal(await pool.call("say", { text: "from a call" }), "said");
	await pool.eval('coroDoLater(wait(0.02); "from a timer" println)');
	await until(() => heard.length === 2 && warnings.length === 8);
	assert.deepEqual(heard, ["from a call\n", "from a timer\n"]);
	for (const warning of warnings) assert.equal(warning.name, "IoOutputListenerWarning");
	const reasons = warnings.map(warning => warning.message);
	for (const reason of ["listener failed", "async listener failed", "[object Object]", "then getter failed"]) {
		assert.equal(reasons.filter(message => message === `An Io output listener threw: ${reason}`).length, 2, reason);
	}
	assert.ok(warnings.some(warning => warning.cause === nullObject));

	assert.equal(await pool.call("say", { text: "again" }), "said");
	assert.deepEqual(await other.eval("1 + 1"), { status: 0, output: "2" });
});

test("what a failed call printed goes to onOutput, and the error holds only the exception", { timeout: 10000 }, async (t) => {
	for (const concurrency of [1, 2]) {
		const pool = await load(t, {
			workers: 1, concurrency,
			ioFiles: [await ioFile(t, 'Lobby fail := method(args, "before failure" println; Exception raise("failure detail"))')],
		});
		let heard = "";
		pool.onOutput(text => { heard += text; });
		const error = await pool.call("fail").then(() => assert.fail("the call resolved"), e => e);
		assert.match(error.message, /^Exception: failure detail\n/, `concurrency ${concurrency}`);
		assert.doesNotMatch(error.message, /before failure/, `concurrency ${concurrency}`);
		assert.equal(heard, "before failure\n", `concurrency ${concurrency}`);

		await assert.rejects(pool.call("missing"), /^Error: Unknown Lobby method: missing|Unknown Lobby method: missing/);
		assert.equal(heard, "before failure\n");
	}
});

test("the default pool keeps 1.1 output for failed calls", { timeout: 10000 }, async (t) => {
	await loadIo({ workers: 1, ioFiles: [await ioFile(t, 'Lobby fail := method(args, "before failure" println; Exception raise("failure detail"))')] });
	t.after(closeIo);
	const stdout = captureStdout(t);
	await assert.rejects(ioCall("fail"), error => /before failure\n[\s\S]*Exception: failure detail/.test(error.message));
	stdout.restore();
	assert.equal(stdout.text, "");
});

test("loadIo(path, options) reads options through getters", { timeout: 10000 }, async (t) => {
	const file = await ioFile(t, 'Lobby who := method(args, "getter")');
	class Options {
		get workers() { return 1; }
		get ioFiles() { return [file]; }
	}
	const require = createRequire(import.meta.url);
	await loadIo(require.resolve("@iolanguage/io/io_browser.wasm"), new Options());
	t.after(closeIo);
	assert.equal(await ioCall("who"), "getter");
});

test("a failed call's full error text reaches the caller in every mode", { timeout: 10000 }, async (t) => {
	const file = await ioFile(t, 'Lobby failLong := method(args, "before failure" println; Exception raise("x" repeated(24000)))');
	const long = /^Exception: x{24000}\n/;
	for (const concurrency of [1, 2]) {
		const pool = await load(t, { workers: 1, concurrency, ioFiles: [file] });
		let heard = "";
		pool.onOutput(text => { heard += text; });
		await assert.rejects(pool.call("failLong"), error => long.test(error.message), `concurrency ${concurrency}`);
		assert.equal(heard, "before failure\n");
	}

	await loadIo({ workers: 1, ioFiles: [file] });
	t.after(closeIo);
	const stdout = captureStdout(t);
	await assert.rejects(ioCall("failLong"), error => /^before failure\n\n {2}Exception: x{24000}\n/.test(error.message));
	stdout.restore();
	assert.equal(stdout.text, "");
});

test("a failed call's error does not go through methods the application overrides for output", { timeout: 10000 }, async (t) => {
	for (const concurrency of [1, 2]) {
		const pool = await load(t, { workers: 1, concurrency });
		await pool.eval('Sequence print = method(nil); Sequence println = method(nil); Lobby fail := method(args, Exception raise("original failure"))');
		await assert.rejects(pool.call("fail"), error => /^Exception: original failure\n/.test(error.message), `concurrency ${concurrency}`);
	}
});

test("non-ASCII results and errors cross the bridge as UTF-8 in both modes", { timeout: 10000 }, async (t) => {
	const file = await ioFile(t, [
		'Lobby ret := method(args, "é한😀")',
		'Lobby fail := method(args, Exception raise("é한😀 failure"))',
		'Lobby failWide := method(args, Exception raise("한" repeated(50000) .. "😀" repeated(20000)))',
	].join("\n"));
	const wide = "한".repeat(50000) + "😀".repeat(20000);
	for (const concurrency of [1, 2]) {
		const pool = await load(t, { workers: 1, concurrency, ioFiles: [file] });
		assert.equal(await pool.call("ret"), "é한😀");
		await assert.rejects(pool.call("fail"), error => error.message.startsWith("Exception: é한😀 failure\n"));
		const error = await pool.call("failWide").then(() => assert.fail("the call resolved"), e => e);
		assert.ok(!error.message.includes("�"), `a character was split at concurrency ${concurrency}`);
		if (concurrency === 1) {
			// 230 KB of UTF-8 arrives whole, in pieces cut at character boundaries.
			assert.equal(error.message.split("\n")[0], `Exception: ${wide}`);
		} else {
			assert.match(error.message, /^Exception: 한+\n\.\.\. \(Io error truncated: \d+ bytes could not be sent to JS/);
		}
	}
});

test("a call whose result cannot cross the bridge still delivers its output", { timeout: 10000 }, async (t) => {
	const file = await ioFile(t, [
		'Lobby big := method(args, "before large result" println; "x" repeated(65536))',
		'Lobby notText := method(args, "before bad result" println; o := Object clone; o asString := method(5); o)',
	].join("\n"));
	for (const concurrency of [1, 2]) {
		const pool = await load(t, { workers: 1, concurrency, ioFiles: [file] });
		let heard = "";
		pool.onOutput(text => { heard += text; });
		await assert.rejects(pool.call("big"), { code: "ERR_IO_RESULT_TOO_LARGE" });
		assert.equal(heard, "before large result\n", `concurrency ${concurrency}`);
		heard = "";
		await assert.rejects(pool.call("notText"), /asString must return a string/);
		assert.equal(heard, "before bad result\n", `concurrency ${concurrency}`);
	}
});
