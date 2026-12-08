import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { Io } from "@iolanguage/io";

const CALL_SOURCE = await readFile(new URL("./io/call.io", import.meta.url), "utf8");
const CALL_SLOTS = ["__io_call_method", "__io_call_args", "__io_call_result", "__io_call_result_bytes",
	"__io_call_error", "__io_call_error_count", "__io_call_failed", "__io_call_failure"];

const EXIT_POLL_MS = 25;
// The C output buffer is only cleared when an eval starts. Workers that only run
// concurrent calls start no eval, so run an empty one once this much output has piled up.
const OUTPUT_DRAIN_CHARS = 64 * 1024;

async function compileWasm(path) {
	const wasm = await WebAssembly.compile(await readFile(path));
	const functions = new Set(WebAssembly.Module.exports(wasm)
		.filter(({ kind }) => kind === "function").map(({ name }) => name));
	const required = ["io_tick", "io_next_wake_ms", "io_get_eval_output_len",
		"io_set_time_slice_ms", "io_interrupt"];
	const missing = required.filter(name => !functions.has(name));
	if (missing.length) {
		throw new Error(`Incompatible Io WASM at ${path}. Missing scheduler exports: ${missing.join(", ")}. Use the bundled WASM or a compatible build.`);
	}
	return wasm;
}

const { wasmPath, ioFiles, timeSlice, failedOutputInError } = workerData;
const vm = await Io.load({
	wasm: wasmPath === undefined ? undefined : await compileWasm(wasmPath),
	timeSlice,
});
// Output goes to the main thread, which hands it to the pool's onOutput listeners
// or writes it to process.stdout. It is posted before the job's result.
const writeOutput = (output) => parentPort.postMessage({ output });

try {
	for (const file of ioFiles) {
		const result = await vm.eval(await readFile(file, "utf8"));
		if (result.status !== 0) throw new Error(`Failed to load ${file}: ${result.output.trim()}`);
	}
} catch (error) {
	vm.dispose();
	throw error;
}

let activeId;
let outputSinceEval = 0;
let draining;
vm.onOutput((output) => {
	writeOutput(output);
	outputSinceEval += output.length;
	if (outputSinceEval >= OUTPUT_DRAIN_CHARS && !draining && activeId === undefined) {
		// Not from inside the listener: it runs while the VM delivers output.
		draining = new Promise(setImmediate).then(drainOutput)
			.catch(error => process.stderr.write(`Io output drain failed: ${error.message}\n`))
			.finally(() => { draining = undefined; });
	}
});

/** Run an empty eval to clear the output buffer. Its output, if any, is printed. */
async function drainOutput() {
	if (vm.exitCode !== null || activeId !== undefined) return;
	outputSinceEval = 0;
	const { output } = await vm.eval("nil");
	if (output) writeOutput(output);
}

// Test hook: the length of the VM's C output buffer.
globalThis[Symbol.for("@on-the-ground/io-nodejs/outputBufferLength")] = () => vm.wasm.exports.io_get_output_len();

// Concurrent calls: each runs in its own coroutine and reports back through `done`.
// Same method check and result conversion as CALL_SOURCE. Not a Block, so ioCall cannot reach it.
const setup = await vm.eval(await readFile(new URL("./io/bridge.io", import.meta.url), "utf8"));
if (setup.status !== 0) throw new Error(`Failed to set up Io call bridge: ${setup.output.trim()}`);
// The default pool keeps 1.1's failed serial calls: the printed output is part of the error.
if (failedOutputInError) vm.lobby.__io_call_rethrow = true;
const bridge = vm.lobby.__io_bridge();
const spawned = new Set();
let exitPoll;
let exitReported = false;

const toMap = args => args instanceof Map ? args : new Map(Object.entries(args));

// Values cross the JS bridge through one fixed buffer in the VM.
const BRIDGE_BYTES = vm.wasm.exports.io_get_bridge_buf_size();
const STRING_HEADER_BYTES = 5;

function sizeError(code, subject) {
	const error = new RangeError(`${subject} too large for the ${BRIDGE_BYTES}-byte JS bridge buffer`);
	error.code = code;
	return error;
}

/** Copy a call's method name and args into the VM. They are serialized before Io runs. */
function sendArgs(send) {
	try {
		return send();
	} catch (error) {
		if (error instanceof RangeError) throw sizeError("ERR_IO_ARGS_TOO_LARGE", "Io call arguments are");
		throw error;
	}
}

/**
 * A coroutine that calls `System exit` never reports back, and neither do the other
 * coroutines of that VM. Watch for it while concurrent calls are in flight.
 */
function reportExit() {
	const exitCode = vm.exitCode;
	if (exitCode === null || exitReported) return exitCode !== null;
	exitReported = true;
	clearInterval(exitPoll);
	parentPort.postMessage({ exited: true, exitCode });
	return true;
}

function finishSpawned(id, response) {
	if (!spawned.delete(id)) return;
	if (spawned.size === 0) {
		clearInterval(exitPoll);
		exitPoll = undefined;
	}
	if (vm.exitCode !== null) {
		reportExit();
		return;
	}
	// `done` runs inside the VM's scheduler tick, and the VM hands over what the call
	// printed only when that tick ends. Post the result after it, so that the call's
	// output reaches the main thread first.
	queueMicrotask(() => parentPort.postMessage({ id, ...response, exitCode: null }));
}

function spawnCall(job) {
	spawned.add(job.id);
	exitPoll ??= setInterval(reportExit, EXIT_POLL_MS);
	try {
		sendArgs(() => bridge.spawn(job.method, toMap(job.args), (ok, value, code) => {
			if (ok && typeof value !== "string") {
				finishSpawned(job.id, { error: "Io result asString must return a string" });
			} else if (code === "ERR_IO_RESULT_TOO_LARGE") {
				finishSpawned(job.id, { error: sizeError(code, "Io call result is").message, code });
			} else {
				finishSpawned(job.id, ok ? { value } : { error: String(value).trim() });
			}
		}));
	} catch (error) {
		finishSpawned(job.id, { error: error.message, code: error.code });
	}
}

async function callLobby(method, args) {
	try {
		sendArgs(() => {
			vm.lobby.__io_call_method = method;
			vm.lobby.__io_call_args = toMap(args);
		});
		const result = await vm.eval(CALL_SOURCE);
		if (result.status !== 0) throw new Error(result.output.trim());
		// What the method printed is delivered however the call ends: with a value, an Io
		// exception, or a result that cannot cross the bridge.
		if (result.output) writeOutput(result.output);
		if (vm.lobby.getSlot("__io_call_failed") === true) {
			// The error arrives in pieces that each fit the bridge buffer, so it is never cut.
			const count = vm.lobby.getSlot("__io_call_error_count");
			let message = "";
			for (let i = 0; i < count; i++) message += bridge.errorChunk(i);
			throw new Error(message.trim());
		}
		const value = vm.lobby.getSlot("__io_call_result");
		if (typeof value !== "string") {
			// The bridge reads a value that does not fit its buffer as null.
			const bytes = vm.lobby.getSlot("__io_call_result_bytes");
			if (bytes + STRING_HEADER_BYTES > BRIDGE_BYTES) throw sizeError("ERR_IO_RESULT_TOO_LARGE", "Io call result is");
			throw new TypeError("Io result asString must return a string");
		}
		return value;
	} finally {
		if (vm.exitCode === null) {
			for (const slot of CALL_SLOTS) vm.lobby.removeSlot(slot);
		}
	}
}

parentPort.on("message", async (job) => {
	if (job.type === "interrupt") {
		if (activeId === job.id) vm.interrupt();
		return;
	}
	if (job.type === "ping") {
		// Answering proves that this thread is not stuck inside Io.
		parentPort.postMessage({ pong: job.id });
		return;
	}

	// Jobs never start while the output drain's eval runs.
	if (draining) await draining;
	const exitCode = vm.exitCode;
	if (exitCode !== null) {
		parentPort.postMessage({ id: job.id, skipped: true, exitCode });
		return;
	}

	if (job.type === "spawn") {
		spawnCall(job);
		return;
	}

	activeId = job.id;
	outputSinceEval = 0;
	let response;
	try {
		if (job.type === "call") {
			response = { value: await callLobby(job.method, job.args) };
		} else {
			const { status, output } = await vm.eval(job.code);
			response = { value: { status, output: output.replace(/^==> /, "").replace(/\n$/, "") } };
		}
	} catch (error) {
		response = { error: error.message, code: error.code };
	}
	activeId = undefined;
	parentPort.postMessage({ id: job.id, ...response, exitCode: vm.exitCode });
});

parentPort.postMessage({ ready: true });
