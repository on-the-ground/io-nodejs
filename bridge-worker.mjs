import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { Io } from "@iolanguage/io";

const CALL_SOURCE = `
if(Lobby hasLocalSlot(Lobby __io_call_method) not, Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
if((Lobby getSlot(Lobby __io_call_method) type != "Block") or(Lobby getSlot(Lobby __io_call_method) isActivatable not),
	Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
Lobby setSlot("__io_call_result", Lobby perform(Lobby __io_call_method asSymbol, Lobby __io_call_args))
Lobby setSlot("__io_call_result", if(Lobby getSlot("__io_call_result") isNil, "", Lobby getSlot("__io_call_result") asString))
nil
`;
const CALL_SLOTS = ["__io_call_method", "__io_call_args", "__io_call_result"];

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

vm.onOutput(writeOutput);
let activeId;

async function callLobby(method, args) {
	try {
		vm.lobby.__io_call_method = method;
		vm.lobby.__io_call_args = args instanceof Map ? args : new Map(Object.entries(args));
		const result = await vm.eval(CALL_SOURCE);
		if (result.status !== 0) throw new Error(result.output.trim());
		const value = vm.lobby.getSlot("__io_call_result");
		if (typeof value !== "string") throw new TypeError("Io result asString must return a string");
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

	const exitCode = vm.exitCode;
	if (exitCode !== null) {
		parentPort.postMessage({ id: job.id, skipped: true, exitCode });
		return;
	}

	activeId = job.id;
	let response;
	try {
		if (job.type === "call") {
			response = { value: await callLobby(job.method, job.args) };
		} else {
			const { status, output } = await vm.eval(job.code);
			response = { value: { status, output: output.replace(/^==> /, "").replace(/\n$/, "") } };
		}
	} catch (error) {
		response = { error: error.message };
	}
	activeId = undefined;
	parentPort.postMessage({ id: job.id, ...response, exitCode: vm.exitCode });
});

parentPort.postMessage({ ready: true });
