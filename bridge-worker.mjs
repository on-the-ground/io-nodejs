import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { Io } from "@iolanguage/io";

const CALL_SOURCE = `
if(Lobby hasLocalSlot(Lobby __io_call_method) not, Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
if((Lobby getSlot(Lobby __io_call_method) type != "Block") or(Lobby getSlot(Lobby __io_call_method) isActivatable not),
	Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
Lobby setSlot("__io_call_result", Lobby perform(Lobby __io_call_method asSymbol, Lobby __io_call_args))
Lobby setSlot("__io_call_result", if(Lobby getSlot("__io_call_result") isNil, "", Lobby getSlot("__io_call_result") asString))
// Bytes the result takes on the JS bridge, so that JS can tell why a read failed.
Lobby setSlot("__io_call_result_bytes",
	if(Lobby getSlot("__io_call_result") type == "Sequence", Lobby getSlot("__io_call_result") asUTF8 sizeInBytes, -1))
nil
`;
const CALL_SLOTS = ["__io_call_method", "__io_call_args", "__io_call_result", "__io_call_result_bytes"];

// Concurrent calls: each runs in its own coroutine and reports back through `done`.
// Same method check and result conversion as CALL_SOURCE. Not a Block, so ioCall cannot reach it.
const BRIDGE_SOURCE = `
Lobby __io_bridge := Object clone do(
	spawn := method(name, args, done,
		coroDoLater(Lobby __io_bridge run(name, args, done))
		nil
	)
	run := method(name, args, done,
		r := nil
		e := try(
			if(Lobby hasLocalSlot(name) not, Exception raise("Unknown Lobby method: " .. name))
			if((Lobby getSlot(name) type != "Block") or(Lobby getSlot(name) isActivatable not),
				Exception raise("Unknown Lobby method: " .. name))
			r = Lobby perform(name asSymbol, args)
			// Read r with getSlot: sending a message to a method value would run it.
			r = if(getSlot("r") isNil, "", getSlot("r") asString)
		)
		if(e isNil, return report(done, true, r))
		// The same text a failed eval prints: the error and its Io backtrace.
		m := nil
		try(m = e coroutine backTraceString)
		if(m isNil or(m type != "Sequence") or(m isEmpty),
			if(try(m = "Exception: " .. e error asString), m = "Exception: " .. e type))
		report(done, false, m)
	)
	// Settle the call even when its value cannot be sent to JS, for example because it
	// does not fit the JS bridge. Falls back to a short diagnostic.
	report := method(done, ok, value,
		sent := try(done call(ok, value))
		if(sent isNil, return nil)
		note := nil
		if(try(note = if(ok,
				"Exception: Io result could not be sent to JS: " .. sent error,
				value exSlice(0, 1024) .. "\n... (Io error truncated: " .. value size ..
					" bytes could not be sent to JS: " .. sent error .. ")")),
			note = "Exception: Io call failed and its error could not be sent to JS")
		code := nil
		try(if(ok and(sent error asString containsSeq("overflow")), code = "ERR_IO_RESULT_TOO_LARGE"))
		if(try(done call(false, note, code)),
			done call(false, "Exception: Io call failed and its error could not be sent to JS"))
	)
)
nil
`;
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

const { wasmPath, ioFiles, timeSlice } = workerData;
const vm = await Io.load({
	wasm: wasmPath === undefined ? undefined : await compileWasm(wasmPath),
	timeSlice,
});
const writeOutput = (output) => process.stdout.write(output);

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

const setup = await vm.eval(BRIDGE_SOURCE);
if (setup.status !== 0) throw new Error(`Failed to set up Io call bridge: ${setup.output.trim()}`);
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
	parentPort.postMessage({ id, ...response, exitCode: null });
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
		const value = vm.lobby.getSlot("__io_call_result");
		if (typeof value !== "string") {
			// The bridge reads a value that does not fit its buffer as null.
			const bytes = vm.lobby.getSlot("__io_call_result_bytes");
			if (bytes + STRING_HEADER_BYTES > BRIDGE_BYTES) throw sizeError("ERR_IO_RESULT_TOO_LARGE", "Io call result is");
			throw new TypeError("Io result asString must return a string");
		}
		if (result.output) writeOutput(result.output);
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
