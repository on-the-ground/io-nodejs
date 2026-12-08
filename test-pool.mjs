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
