import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const WORKER_SCRIPT = new URL("./bridge-worker.mjs", import.meta.url);
const MAX_TIMER_MS = 2_147_483_647;
const CREATE = Symbol("IoPool");
// The pool that loadIo() started, for the module-level functions.
let currentPool;
let nextJobId = 0;

/**
 * A pool of worker threads, each with its own Io VM. Create one with
 * `IoPool.load()`. Pools are independent: each has its own workers, queue,
 * options and output listeners.
 */
export class IoPool {
	#pool;

	constructor(token, pool) {
		if (token !== CREATE) throw new TypeError("Use IoPool.load() to create an Io worker pool");
		this.#pool = pool;
	}

	/** Start the workers and resolve once every worker has loaded its VM and ioFiles. */
	static async load(options) {
		const pool = createPool(options);
		const instance = new IoPool(CREATE, pool);
		await startPool(pool);
		return instance;
	}

	/** Evaluate Io source on a worker that has no other job in flight. */
	eval(code, options) {
		return evalJob(this.#pool, code, options);
	}

	/** Call a Lobby method with one Map argument and return its result as text. */
	call(method, args, options) {
		return callJob(this.#pool, method, args, options);
	}

	/**
	 * Receive output that Io prints outside `eval`: from calls, timers, detached
	 * coroutines and actors. While any listener is subscribed, that output goes to
	 * the listeners instead of process.stdout. Returns a function that unsubscribes.
	 */
	onOutput(listener) {
		if (typeof listener !== "function") throw new TypeError("Io output listener must be a function");
		const entry = { listener };
		this.#pool.outputListeners.add(entry);
		return () => { this.#pool.outputListeners.delete(entry); };
	}

	/** Stop the workers and reject all queued and in-flight jobs. Safe to call repeatedly. */
	dispose() {
		return stopPool(this.#pool, new Error("Io worker pool closed"));
	}
}

/**
 * Initialize the default pool used by `ioCall`, `ioEval` and `closeIo`.
 * @deprecated Use `IoPool.load()`.
 */
export async function loadIo(wasmPath, options) {
	if (wasmPath && typeof wasmPath === "object") {
		options = wasmPath;
		wasmPath = undefined;
	}
	if (currentPool) throw new Error("Io worker pool already initialized. Call closeIo() first.");
	if (wasmPath !== undefined && typeof wasmPath !== "string") throw new TypeError("wasmPath must be a filesystem path");
	// Read the options object itself (getters included); the path only overrides `wasm`.
	const pool = createPool(options, { wasmPath, legacy: true });
	currentPool = pool;
	await startPool(pool);
}

function wasmFile(wasm) {
	if (wasm === undefined || typeof wasm === "string") return wasm;
	if (wasm instanceof URL && wasm.protocol === "file:") return fileURLToPath(wasm);
	throw new TypeError("wasm must be a filesystem path or a file: URL");
}

function createPool(options, { wasmPath: wasmOverride, legacy = false } = {}) {
	if (options !== undefined && (options === null || typeof options !== "object")) {
		throw new TypeError("Io pool options must be an object");
	}
	const {
		wasm, workers = 2, maxQueue = 1000, ioFiles = [], timeSlice = 0, timeoutMs = 0, concurrency = 1,
	} = options ?? {};
	const wasmPath = wasmOverride ?? wasmFile(wasm);
	if (!Number.isInteger(workers) || workers < 1) throw new RangeError("workers must be a positive integer");
	if (!Number.isInteger(maxQueue) || maxQueue < 1) throw new RangeError("maxQueue must be a positive integer");
	if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be a positive integer");
	for (const [name, value] of Object.entries({ timeSlice, timeoutMs })) {
		if (!Number.isFinite(value) || value < 0 || value > MAX_TIMER_MS) {
			throw new RangeError(`${name} must be between 0 and ${MAX_TIMER_MS} milliseconds`);
		}
	}

	return {
		// The default pool keeps 1.1's output handling for failed serial calls.
		workerData: { wasmPath, ioFiles, timeSlice, failedOutputInError: legacy },
		// lanes[i] is the worker that currently serves lane i. A replacement keeps the lane,
		// so a key always maps to the same lane.
		lanes: new Array(workers).fill(null),
		workers: new Set(),
		terminations: new Set(),
		queue: [],
		busyKeys: new Map(),
		// Lanes whose replaced worker has not exited yet: lane -> { pending, expired, timer }.
		stopping: new Map(),
		outputListeners: new Set(),
		maxQueue,
		timeoutMs,
		concurrency,
		ready: false,
	};
}

async function startPool(pool) {
	try {
		await Promise.all(pool.lanes.map((_, lane) => spawnWorker(pool, lane)));
		if (pool.closing) throw new Error("Io worker pool closed during initialization");
		pool.ready = true;
		drain(pool);
	} catch (error) {
		await stopPool(pool, error);
		throw error;
	}
}

/**
 * Output that Io printed outside an eval goes to the pool's listeners, or to stdout.
 * A listener that throws, or returns a Promise that rejects, does not keep the others
 * from hearing the output and does not reach the worker's message handler: it is
 * reported as a process warning. Listeners are not awaited.
 */
function emitOutput(pool, text) {
	if (pool.outputListeners.size === 0) {
		process.stdout.write(text);
		return;
	}
	for (const { listener } of [...pool.outputListeners]) {
		try {
			const result = listener(text);
			if (result !== null && (typeof result === "object" || typeof result === "function")) {
				// Promise.resolve also turns a thenable whose `then` throws into a rejection.
				Promise.resolve(result).catch(reportListenerError);
			}
		} catch (error) {
			reportListenerError(error);
		}
	}
}

/** Describe any thrown value without throwing: it can be null-prototype, a Proxy, or have a throwing getter. */
function describeThrown(value) {
	try {
		if (value instanceof Error) return String(value.message);
	} catch {}
	try {
		return String(value);
	} catch {}
	try {
		return Object.prototype.toString.call(value);
	} catch {}
	return "a value that cannot be described";
}

function reportListenerError(error) {
	try {
		const warning = new Error(`An Io output listener threw: ${describeThrown(error)}`, { cause: error });
		warning.name = "IoOutputListenerWarning";
		warning.code = "ERR_IO_OUTPUT_LISTENER";
		process.emitWarning(warning);
	} catch {
		// Reporting must never take down the pool.
	}
}

function spawnWorker(pool, lane) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(WORKER_SCRIPT, { workerData: pool.workerData });
		const slot = { worker, lane, rejectInit: reject, ready: false, exclusive: false, jobs: new Map() };
		pool.workers.add(slot);
		pool.lanes[lane] = slot;
		worker.on("message", (message) => {
			// Output printed before a worker was replaced still reaches the listeners.
			if (message.output !== undefined) {
				emitOutput(pool, message.output);
				return;
			}
			if (slot.retired) return;
			if (message.ready) {
				slot.ready = true;
				slot.rejectInit = undefined;
				resolve();
				drain(pool);
				return;
			}
			onJobMessage(pool, slot, message);
			drain(pool);
		});
		worker.on("error", error => recoverWorker(pool, slot, error));
		worker.on("exit", code => recoverWorker(pool, slot, new Error(`Io worker exited with code ${code}`)));
	});
}

function onJobMessage(pool, slot, message) {
	const { id, error, value, exitCode } = message;
	if (message.pong !== undefined) {
		if (slot.probe?.id === message.pong) {
			clearTimeout(slot.probe.timer);
			slot.probe = undefined;
		}
		return;
	}
	if (message.exited) {
		recoverWorker(pool, slot, new Error(`Io VM exited with code ${exitCode}`));
		return;
	}

	const job = slot.jobs.get(id);
	if (!job) return;
	takeJob(pool, slot, job);
	if (message.skipped) {
		const exitError = new Error(`Io VM exited with code ${exitCode} before running the job`);
		if (!pool.closing && !job.expired && !job.retried) {
			job.retried = true;
			pool.queue.unshift(job);
		} else {
			job.reject(exitError);
		}
		recoverWorker(pool, slot, exitError);
		return;
	}

	if (error === undefined) job.resolve(value);
	else job.reject(jobError(error, message.code));
	if (exitCode !== null && exitCode !== undefined) {
		recoverWorker(pool, slot, new Error(`Io VM exited with code ${exitCode}`));
	}
}

function jobError(message, code) {
	const error = code?.startsWith("ERR_IO_") && code.endsWith("_TOO_LARGE") ? new RangeError(message) : new Error(message);
	if (code !== undefined) error.code = code;
	return error;
}

/** Remove a job from its worker and release its capacity, key and timers. */
function takeJob(pool, slot, job) {
	if (!slot.jobs.delete(job.id)) return false;
	if (job.exclusive) slot.exclusive = false;
	if (job.key !== undefined) pool.busyKeys.delete(job.key);
	clearTimeout(job.deadline);
	clearTimeout(job.interruptDeadline);
	return true;
}

function retireWorker(pool, slot, error) {
	if (slot.retired) return;
	slot.retired = true;
	clearTimeout(slot.probe?.timer);
	clearTimeout(slot.stall);
	slot.rejectInit?.(error);
	for (const job of [...slot.jobs.values()]) {
		takeJob(pool, slot, job);
		job.reject(error);
	}
	pool.workers.delete(slot);

	const termination = slot.worker.terminate();
	pool.terminations.add(termination);
	termination.then(
		() => pool.terminations.delete(termination),
		() => pool.terminations.delete(termination),
	);
	return termination;
}

function recoverWorker(pool, slot, error) {
	if (slot.retired) return;
	const replace = slot.ready && pool.ready && !pool.closing;
	const termination = retireWorker(pool, slot, error);
	if (replace) {
		holdLane(pool, slot.lane, termination);
		spawnWorker(pool, slot.lane).catch(startupError => loseLane(pool, slot.lane, startupError));
	}
}

/**
 * Terminating a worker stops Io, but not a synchronous host call that is still
 * running on that thread (such as `child_process.spawnSync`). Until the old worker
 * has exited, keyed jobs of its lane wait, so that calls with one key never overlap.
 * The replacement serves unkeyed jobs meanwhile. If the old worker has not exited
 * within the recovery bound, the lane's queued and new keyed jobs are rejected
 * until it does.
 */
function holdLane(pool, lane, termination) {
	let hold = pool.stopping.get(lane);
	if (!hold) {
		hold = { pending: 0, expired: false };
		const bound = recoveryMs(pool);
		hold.timer = setTimeout(() => {
			if (pool.closing || pool.stopping.get(lane) !== hold) return;
			hold.expired = true;
			rejectLaneJobs(pool, lane, stoppingError(bound));
			drain(pool);
		}, bound);
		pool.stopping.set(lane, hold);
	}
	hold.pending++;
	const release = () => {
		if (--hold.pending > 0) return;
		clearTimeout(hold.timer);
		if (pool.stopping.get(lane) === hold) pool.stopping.delete(lane);
		drain(pool);
	};
	termination.then(release, release);
}

function recoveryMs(pool) {
	return Math.max(pool.timeoutMs, graceMs(pool));
}

function stoppingError(bound) {
	const error = new Error(`The Io worker for this key is still stopping after ${bound} ms: a replaced worker has not exited`);
	error.code = "ERR_IO_WORKER_STOPPING";
	return error;
}

function rejectLaneJobs(pool, lane, error) {
	for (let i = pool.queue.length - 1; i >= 0; i--) {
		const job = pool.queue[i];
		if (job.lane === lane) {
			pool.queue.splice(i, 1);
			job.reject(error);
		}
	}
}

/** A lane whose replacement failed can no longer serve its keys. */
function loseLane(pool, lane, error) {
	if (pool.closing) return;
	pool.lanes[lane] = null;
	const lost = error instanceof Error ? error : new Error(String(error));
	for (let i = pool.queue.length - 1; i >= 0; i--) {
		const job = pool.queue[i];
		if (job.lane === lane || pool.workers.size === 0) {
			pool.queue.splice(i, 1);
			job.reject(lost);
		}
	}
	drain(pool);
}

function onDeadline(pool, slot, job) {
	if (!slot.jobs.has(job.id) || pool.closing) return;
	const error = new Error(`Io job timed out after ${pool.timeoutMs} ms`);
	error.code = "ERR_IO_TIMEOUT";
	job.expired = true;
	job.reject(error);

	// A concurrent call runs in a background coroutine, which the VM cannot interrupt.
	// The call keeps its capacity until Io finishes it, unless the worker has to go.
	if (!job.exclusive) {
		onConcurrentDeadline(pool, slot);
		drain(pool);
		return;
	}

	// Keep the worker occupied until the eval settles or the worker is replaced.
	try {
		slot.worker.postMessage({ type: "interrupt", id: job.id });
		job.interruptDeadline = setTimeout(() => recoverWorker(pool, slot, error), graceMs(pool));
	} catch {
		recoverWorker(pool, slot, error);
	}
}

function graceMs(pool) {
	return Math.min(MAX_TIMER_MS, Math.max(250, 2 * pool.workerData.timeSlice));
}

/**
 * Replace the worker when it can no longer serve jobs: every slot is held by a call
 * that already timed out, or the worker thread does not answer. The thread is
 * blocked when Io computes without ever waiting and without a time slice, or inside
 * a callback that a C primitive runs (such as a sortBy comparator), where a time
 * slice cannot hand control back to JS.
 */
function onConcurrentDeadline(pool, slot) {
	const jobs = [...slot.jobs.values()];
	if (jobs.length >= pool.concurrency && jobs.every(job => job.expired)) {
		recoverWorker(pool, slot, new Error(`Io worker replaced: all ${pool.concurrency} calls in flight timed out`));
		return;
	}
	if (slot.probe) return;
	const grace = graceMs(pool);
	const probe = { id: ++nextJobId };
	probe.timer = setTimeout(() => {
		if (slot.probe === probe) {
			recoverWorker(pool, slot, new Error(`Io worker replaced: it did not respond within ${grace} ms after a call timed out`));
		}
	}, grace);
	slot.probe = probe;
	try {
		slot.worker.postMessage({ type: "ping", id: probe.id });
	} catch (error) {
		recoverWorker(pool, slot, error);
	}
}

function canAccept(pool, slot, job) {
	if (!slot || !slot.ready || slot.retired || slot.exclusive) return false;
	return job.exclusive ? slot.jobs.size === 0 : slot.jobs.size < pool.concurrency;
}

function slotsByLoad(pool) {
	return [...pool.workers]
		.filter(slot => slot.ready && !slot.retired)
		.sort((a, b) => a.jobs.size - b.jobs.size || a.lane - b.lane);
}

function drain(pool) {
	if (!pool.ready || pool.closing) return;
	// A job that waits for capacity on a specific worker reserves it, so that later jobs
	// cannot keep that worker busy forever. Exclusive jobs (ioEval, or every call when
	// concurrency is 1) need an idle worker; keyed jobs need their lane's worker.
	const reserved = new Set();
	// Workers where a call that already timed out keeps a queued job waiting.
	const stalled = new Set();
	for (let i = 0; i < pool.queue.length;) {
		const job = pool.queue[i];
		// A keyed job whose lane's previous worker is still stopping waits without
		// reserving the replacement, which unkeyed jobs can use meanwhile.
		if (job.lane !== undefined && pool.stopping.has(job.lane)) {
			i++;
			continue;
		}
		if (job.key !== undefined && pool.busyKeys.has(job.key)) {
			const holder = pool.busyKeys.get(job.key);
			if (isLingering(holder)) stalled.add(holder.slot);
			i++;
			continue;
		}
		const candidates = job.lane === undefined ? slotsByLoad(pool) : [pool.lanes[job.lane]].filter(Boolean);
		const target = candidates.find(slot => !reserved.has(slot) && canAccept(pool, slot, job));
		if (target) {
			pool.queue.splice(i, 1);
			dispatch(pool, target, job);
			continue;
		}
		if (job.exclusive || job.lane !== undefined) {
			const wait = candidates.find(slot => !reserved.has(slot));
			if (wait) reserved.add(wait);
			if (wait && job.exclusive && [...wait.jobs.values()].some(isLingering)) stalled.add(wait);
		}
		i++;
	}
	watchStalls(pool, stalled);
}

/** A concurrent call that timed out but still runs: only Io finishing it, or the worker going, frees it. */
function isLingering(job) {
	return job.expired && !job.exclusive;
}

/**
 * A timed-out call that never finishes would hold its key, or keep an ioEval from
 * getting an idle worker, forever. When it keeps a queued job waiting for another
 * timeoutMs, replace the worker. The queued job then runs on the replacement, after
 * the timed-out call has stopped, so per-key order holds.
 */
function watchStalls(pool, stalled) {
	for (const slot of pool.workers) {
		if (!stalled.has(slot)) {
			clearTimeout(slot.stall);
			slot.stall = undefined;
		} else if (slot.stall === undefined) {
			slot.stall = setTimeout(() => {
				slot.stall = undefined;
				recoverWorker(pool, slot, new Error(`Io worker replaced: a timed-out call kept queued jobs waiting for ${pool.timeoutMs} ms`));
			}, pool.timeoutMs);
		}
	}
}

function dispatch(pool, slot, job) {
	job.slot = slot;
	slot.jobs.set(job.id, job);
	if (job.exclusive) slot.exclusive = true;
	if (job.key !== undefined) pool.busyKeys.set(job.key, job);
	try {
		slot.worker.postMessage(job.payload);
		if (pool.timeoutMs > 0) job.deadline = setTimeout(() => onDeadline(pool, slot, job), pool.timeoutMs);
	} catch (error) {
		takeJob(pool, slot, job);
		job.reject(error);
	}
}

/** FNV-1a, so that a key maps to the same lane in every process. */
function laneOf(key, lanes) {
	let hash = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0) % lanes;
}

function readKey(options) {
	if (options === undefined) return undefined;
	if (options === null || typeof options !== "object") throw new TypeError("Io job options must be an object");
	const { key } = options;
	if (key === undefined) return undefined;
	if (typeof key === "string") return key;
	if (typeof key === "number" && Number.isFinite(key)) return String(key);
	throw new TypeError("Io job key must be a string or a finite number");
}

function enqueue(pool, payload, { key, exclusive }) {
	if (!pool) return Promise.reject(new Error("Call loadIo() to initialize the Io worker pool."));
	if (pool.closing) return Promise.reject(new Error("Io worker pool is closed."));
	if (pool.workers.size === 0) return Promise.reject(new Error("Io worker pool has no running workers."));
	const lane = key === undefined ? undefined : laneOf(key, pool.lanes.length);
	if (lane !== undefined && pool.lanes[lane] === null) {
		return Promise.reject(new Error(`The Io worker for key ${JSON.stringify(key)} could not be restarted.`));
	}
	if (lane !== undefined && pool.stopping.get(lane)?.expired) {
		return Promise.reject(stoppingError(recoveryMs(pool)));
	}
	if (pool.queue.length >= pool.maxQueue) {
		return Promise.reject(new Error(`Queue full (max ${pool.maxQueue})`));
	}

	return new Promise((resolve, reject) => {
		const id = ++nextJobId;
		pool.queue.push({ id, key, lane, exclusive, payload: { id, ...payload }, resolve, reject });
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
			for (const hold of pool.stopping.values()) clearTimeout(hold.timer);
			for (const slot of pool.workers) retireWorker(pool, slot, error);
			await Promise.allSettled(pool.terminations);
			if (currentPool === pool) currentPool = undefined;
		});
	}
	return pool.closing;
}

function callJob(pool, method, args = {}, options) {
	if (typeof method !== "string") return Promise.reject(new TypeError("Io method must be a string"));
	if (args === null || typeof args !== "object" || Array.isArray(args)) {
		return Promise.reject(new TypeError("Io call args must be an object or Map"));
	}
	let key;
	try {
		key = readKey(options);
	} catch (error) {
		return Promise.reject(error);
	}
	// With concurrency 1 a call runs as the worker's only eval, as before. Above 1 it runs
	// in its own coroutine next to the worker's other calls.
	const concurrent = (pool?.concurrency ?? 1) > 1;
	return enqueue(pool, { type: concurrent ? "spawn" : "call", method, args }, { key, exclusive: !concurrent });
}

function evalJob(pool, code, options) {
	let key;
	try {
		key = readKey(options);
	} catch (error) {
		return Promise.reject(error);
	}
	return enqueue(pool, { type: "eval", code }, { key, exclusive: true });
}

/**
 * Stop the default pool and reject all queued and in-flight jobs.
 * @deprecated Use `IoPool#dispose()`.
 */
export async function closeIo() {
	if (currentPool) await stopPool(currentPool, new Error("Io worker pool closed"));
}

/**
 * Call a Lobby method on the default pool.
 * @deprecated Use `IoPool#call()`.
 */
export function ioCall(method, args, options) {
	return callJob(currentPool, method, args, options);
}

/**
 * Evaluate Io source on the default pool.
 * @deprecated Use `IoPool#eval()`.
 */
export function ioEval(code, options) {
	return evalJob(currentPool, code, options);
}
