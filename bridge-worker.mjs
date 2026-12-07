import { parentPort } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { loadIo, ioCall, ioEval } from "./_bridge.mjs";

parentPort.on("message", async ({ type, wasmPath, ioFiles, method, args, code }) => {
	if (type === "init") {
		try {
			await loadIo(wasmPath);
			for (const file of (ioFiles ?? [])) {
				const { status, output } = await ioEval(readFileSync(file, "utf8"));
				if (status === 1) throw new Error(`Failed to load ${file}: ${output}`);
			}
			parentPort.postMessage({ type: "ready" });
		} catch (e) {
			parentPort.postMessage({ type: "init_error", message: e.message });
		}
		return;
	}

	if (type === "call") {
		try {
			const value = await ioCall(method, args);
			parentPort.postMessage({ type: "result", value });
		} catch (e) {
			parentPort.postMessage({ type: "error", message: e.message });
		}
		return;
	}

	if (type === "eval") {
		try {
			const result = await ioEval(code);
			parentPort.postMessage({ type: "result", value: result });
		} catch (e) {
			parentPort.postMessage({ type: "error", message: e.message });
		}
	}
});


