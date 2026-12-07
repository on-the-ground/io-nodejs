import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const WORKER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "bridge-worker.mjs");

const jobQueue = [];
const allWorkers = [];
const idleWorkers = [];
const pendingJobs = new WeakMap(); // worker → { resolve, reject }
let _maxQueue = 1000;

/**
 * Initialize the worker pool and load the Io VM in each worker.
 *
 * @param {string} wasmPath - Path to io_browser.wasm
 * @param {object} [options]
 * @param {number} [options.workers=1]   - Number of worker threads (= WASM instances)
 * @param {number} [options.maxQueue=1000] - Max pending jobs before back-pressure rejection
 * @param {string[]} [options.ioFiles=[]] - Io source files to evaluate at startup (e.g. js-yielder.io)
 */
export async function loadIo(wasmPath, { workers = 2, maxQueue = 1000, ioFiles = [] } = {}) {
	_maxQueue = maxQueue;
	await Promise.all(
		Array.from({ length: workers }, () => spawnWorker(wasmPath, ioFiles))
	);
}

function spawnWorker(wasmPath, ioFiles) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(WORKER_SCRIPT);

		worker.once("message", (msg) => {
			if (msg.type === "ready") {
				worker.on("message", (msg) => onWorkerMessage(worker, msg));
				worker.on("error", (err) => onWorkerError(worker, err));
				allWorkers.push(worker);
				idleWorkers.push(worker);
				resolve();
			} else {
				reject(new Error(msg.message ?? "Worker init failed"));
			}
		});

		worker.postMessage({ type: "init", wasmPath, ioFiles });
	});
}

function onWorkerMessage(worker, msg) {
	const job = pendingJobs.get(worker);
	pendingJobs.delete(worker);

	if (msg.type === "result") job.resolve(msg.value);
	else job.reject(new Error(msg.message));

	idleWorkers.push(worker);
	drain();
}

function onWorkerError(worker, err) {
	const job = pendingJobs.get(worker);
	if (job) {
		pendingJobs.delete(worker);
		job.reject(err);
	}
	// Worker crashed — removed from pool. Could be respawned here if needed.
}

function drain() {
	while (jobQueue.length > 0 && idleWorkers.length > 0) {
		const job = jobQueue.shift();
		const worker = idleWorkers.pop();
		pendingJobs.set(worker, { resolve: job.resolve, reject: job.reject });
		worker.postMessage(
			job.type === "eval"
				? { type: "eval", code: job.code }
				: { type: "call", method: job.method, args: job.args }
		);
	}
}

function enqueue(job) {
	return new Promise((resolve, reject) => {
		if (jobQueue.length >= _maxQueue) {
			reject(new Error(`Queue full (max ${_maxQueue})`));
			return;
		}
		jobQueue.push({ ...job, resolve, reject });
		drain();
	});
}

/**
 * Terminate all workers and free the pool.
 * Pending jobs in the queue will reject; in-flight jobs may not complete.
 */
export async function closeIo() {
	for (const w of allWorkers) await w.terminate();
	allWorkers.length = 0;
	idleWorkers.length = 0;
}

/**
 * Call a Lobby method with structured args. Returns a Promise that resolves
 * when a worker finishes processing. Rejects if the queue is full.
 */
export function ioCall(method, args = {}) {
	return enqueue({ type: "call", method, args });
}

/**
 * Evaluate raw Io code on any available worker.
 * Returns Promise<{ status, output }>.
 */
export function ioEval(code) {
	return enqueue({ type: "eval", code });
}
