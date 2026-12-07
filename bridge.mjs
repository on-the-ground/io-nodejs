import { Worker } from "node:worker_threads";

const WORKER_SCRIPT = new URL("./bridge-worker.mjs", import.meta.url);
const MAX_TIMER_MS = 2_147_483_647;
let currentPool;
let nextJobId = 0;

/** Initialize the worker pool. The default WASM is bundled with @iolanguage/io. */
export async function loadIo(wasmPath, options) {
	if (wasmPath && typeof wasmPath === "object") {
		options = wasmPath;
		wasmPath = undefined;
	}
	const { workers = 2, maxQueue = 1000, ioFiles = [], timeSlice = 0, timeoutMs = 0 } = options ?? {};
	if (currentPool) throw new Error("Io worker pool already initialized. Call closeIo() first.");
	if (wasmPath !== undefined && typeof wasmPath !== "string") throw new TypeError("wasmPath must be a filesystem path");
	if (!Number.isInteger(workers) || workers < 1) throw new RangeError("workers must be a positive integer");
	if (!Number.isInteger(maxQueue) || maxQueue < 1) throw new RangeError("maxQueue must be a positive integer");
	for (const [name, value] of Object.entries({ timeSlice, timeoutMs })) {
		if (!Number.isFinite(value) || value < 0 || value > MAX_TIMER_MS) {
			throw new RangeError(`${name} must be between 0 and ${MAX_TIMER_MS} milliseconds`);
		}
	}

	const pool = {
		workerData: { wasmPath, ioFiles, timeSlice },
		workers: new Set(),
		terminations: new Set(),
		queue: [],
		maxQueue,
		timeoutMs,
		ready: false,
	};
	currentPool = pool;
	try {
		await Promise.all(Array.from({ length: workers }, () => spawnWorker(pool)));
		if (pool.closing) throw new Error("Io worker pool closed during initialization");
		pool.ready = true;
		drain(pool);
	} catch (error) {
		await stopPool(pool, error);
		throw error;
	}
}

function spawnWorker(pool) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(WORKER_SCRIPT, { workerData: pool.workerData });
		const slot = { worker, rejectInit: reject, ready: false, job: null };
		pool.workers.add(slot);
		worker.on("message", (message) => {
			if (slot.retired) return;
			if (message.ready) {
				slot.ready = true;
				slot.rejectInit = undefined;
				resolve();
				drain(pool);
				return;
			}
			if (slot.job?.id !== message.id) return;
			const { error, value, exitCode } = message;
			if (message.skipped) {
				const job = takeJob(slot);
				const exitError = new Error(`Io VM exited with code ${exitCode} before running the job`);
				if (!pool.closing && !job.expired && !job.retried) {
					job.retried = true;
					pool.queue.unshift(job);
				} else {
					job.reject(exitError);
				}
				recoverWorker(pool, slot, exitError);
				drain(pool);
				return;
			}
			finishJob(slot, error === undefined ? undefined : new Error(error), value);
			if (exitCode !== null) {
				recoverWorker(pool, slot, new Error(`Io VM exited with code ${exitCode}`));
			}
			drain(pool);
		});
		worker.on("error", error => recoverWorker(pool, slot, error));
		worker.on("exit", code => recoverWorker(pool, slot, new Error(`Io worker exited with code ${code}`)));
	});
}

function takeJob(slot) {
	const job = slot.job;
	if (job) {
		slot.job = null;
		clearTimeout(job.deadline);
		clearTimeout(job.interruptDeadline);
	}
	return job;
}

function finishJob(slot, error, value) {
	const job = takeJob(slot);
	if (!job) return;
	if (error) job.reject(error);
	else job.resolve(value);
}

function retireWorker(pool, slot, error) {
	if (slot.retired) return;
	slot.retired = true;
	slot.rejectInit?.(error);
	finishJob(slot, error);
	pool.workers.delete(slot);

	const termination = slot.worker.terminate();
	pool.terminations.add(termination);
	termination.then(
		() => pool.terminations.delete(termination),
		() => pool.terminations.delete(termination),
	);
}

function recoverWorker(pool, slot, error) {
	if (slot.retired) return;
	const replace = slot.ready && pool.ready && !pool.closing;
	retireWorker(pool, slot, error);
	if (replace) {
		spawnWorker(pool).catch((startupError) => {
			if (pool.workers.size === 0) rejectQueuedJobs(pool, startupError);
		});
	}
}

function onDeadline(pool, slot, job) {
	if (slot.job !== job || pool.closing) return;
	const error = new Error(`Io job timed out after ${pool.timeoutMs} ms`);
	error.code = "ERR_IO_TIMEOUT";
	job.expired = true;
	job.reject(error);

	// Keep the worker occupied until the eval settles or the worker is replaced.
	try {
		slot.worker.postMessage({ type: "interrupt", id: job.id });
		const grace = Math.min(MAX_TIMER_MS, Math.max(250, 2 * pool.workerData.timeSlice));
		job.interruptDeadline = setTimeout(() => recoverWorker(pool, slot, error), grace);
	} catch {
		recoverWorker(pool, slot, error);
	}
}

function drain(pool) {
	if (!pool.ready || pool.closing) return;
	for (const slot of pool.workers) {
		if (pool.queue.length === 0) break;
		while (slot.ready && !slot.job && pool.queue.length) {
			const job = pool.queue.shift();
			slot.job = job;
			try {
				slot.worker.postMessage(job.payload);
				if (pool.timeoutMs > 0) job.deadline = setTimeout(() => onDeadline(pool, slot, job), pool.timeoutMs);
			} catch (error) {
				finishJob(slot, error);
			}
		}
	}
}

function enqueue(payload) {
	const pool = currentPool;
	if (!pool) return Promise.reject(new Error("Call loadIo() to initialize the Io worker pool."));
	if (pool.closing || pool.workers.size === 0) {
		return Promise.reject(new Error("Io worker pool is unavailable. Await closeIo() before calling loadIo() again."));
	}
	if (pool.queue.length >= pool.maxQueue) {
		return Promise.reject(new Error(`Queue full (max ${pool.maxQueue})`));
	}

	return new Promise((resolve, reject) => {
		const id = ++nextJobId;
		pool.queue.push({ id, payload: { id, ...payload }, resolve, reject });
		drain(pool);
	});
}

function rejectQueuedJobs(pool, error) {
	for (const job of pool.queue.splice(0)) job.reject(error);
}

function stopPool(pool, error) {
	if (!pool.closing) {
		pool.closing = Promise.resolve().then(async () => {
			rejectQueuedJobs(pool, error);
			for (const slot of pool.workers) retireWorker(pool, slot, error);
			await Promise.allSettled(pool.terminations);
			if (currentPool === pool) currentPool = undefined;
		});
	}
	return pool.closing;
}

/** Stop the pool and reject all queued and in-flight jobs. */
export async function closeIo() {
	if (currentPool) await stopPool(currentPool, new Error("Io worker pool closed"));
}

/** Call a Lobby method with one Map argument and return its result as text. */
export function ioCall(method, args = {}) {
	if (typeof method !== "string") return Promise.reject(new TypeError("Io method must be a string"));
	if (args === null || typeof args !== "object" || Array.isArray(args)) {
		return Promise.reject(new TypeError("Io call args must be an object or Map"));
	}
	return enqueue({ type: "call", method, args });
}

/** Evaluate Io source on an available worker. */
export function ioEval(code) {
	return enqueue({ type: "eval", code });
}
