/**
 * A worker owns one Io VM. With `concurrency: 1` (the default) it runs one public job
 * at a time. Above 1, up to that many calls run at once as separate Io coroutines.
 */
export interface IoPoolOptions {
  /**
   * A filesystem path or file: URL of a WASM build that supports the upstream
   * scheduler. Defaults to the WASM bundled with @iolanguage/io.
   */
  wasm?: string | URL;
  /** Number of independent worker VMs. Defaults to 2. */
  workers?: number;
  /** Maximum number of jobs waiting for a worker. Defaults to 1000. */
  maxQueue?: number;
  /** Io files evaluated in order in each worker before it accepts jobs. */
  ioFiles?: string[];
  /** Milliseconds per VM time slice. Defaults to 0 (no time slicing). */
  timeSlice?: number;
  /**
   * Job deadline in milliseconds, measured from dispatch. Defaults to 0 (disabled).
   * A timeout rejects with code ERR_IO_TIMEOUT. An exclusive job (every job when
   * `concurrency` is 1, and every eval) is interrupted. A concurrent call is
   * only a caller deadline: it keeps running, and keeps its slot, until Io finishes it.
   * The worker is replaced, rejecting its other calls, if it does not answer a liveness
   * check after the deadline, if every slot is held by a timed-out call, or if a
   * timed-out call keeps a queued job (same `key`, or an eval) waiting for another
   * `timeoutMs`. Calls with a `key` of a replaced worker wait until it has exited (a
   * synchronous host call can outlive terminate()), and reject with code
   * ERR_IO_WORKER_STOPPING if that takes longer than max(timeoutMs, 250, 2 × timeSlice).
   * Detached coroutines can keep running if the worker is reused.
   */
  timeoutMs?: number;
  /**
   * Maximum calls in flight per worker. Defaults to 1, which runs each call as
   * the worker's only evaluation. Above 1, calls run as separate coroutines and can
   * interleave at every `await`; use `key` for calls that share VM state.
   */
  concurrency?: number;
}

export interface IoJobOptions {
  /**
   * Jobs with the same key always run on the same worker, one at a time, in submission
   * order. Use it for calls that read or write VM-local state. A worker replaced after a
   * crash or exit starts with fresh state for its keys.
   */
  key?: string | number;
}

export interface IoEvalResult {
  /** 0 for success, 1 for an Io exception, -1 when the VM could not evaluate the source. */
  status: number;
  /** VM output with a leading REPL marker and one trailing newline removed. */
  output: string;
}

/**
 * A pool of worker threads, each with its own Io VM. Pools are independent: each
 * has its own workers, queue, options and output listeners.
 */
export declare class IoPool {
  private constructor();

  /** Start the workers. Resolves once every worker has loaded its VM and `ioFiles`. */
  static load(options?: IoPoolOptions): Promise<IoPool>;

  /**
   * Evaluate source on an available worker. It waits until no other job is in flight
   * on that worker and holds it exclusively. Output of detached coroutines in that VM
   * can still be included. Source longer than 65535 bytes resolves with status -1.
   */
  eval(code: string, options?: IoJobOptions): Promise<IoEvalResult>;

  /**
   * Call a method defined on Lobby with one Map argument. The result is the
   * return value's Io string representation. Nil returns an empty string.
   * What the call prints goes to `onOutput` before the call settles, also when it
   * fails. An Io exception rejects the promise with only the error and its Io
   * backtrace: in full with `concurrency: 1`; above 1, an error that does not fit the
   * 64 KiB bridge buffer is cut to its first 1 KiB of UTF-8 with a note giving its size.
   *
   * The method name and args, and the result, each cross a 64 KiB JS bridge buffer.
   * Larger values reject with a RangeError whose code is ERR_IO_ARGS_TOO_LARGE or
   * ERR_IO_RESULT_TOO_LARGE.
   */
  call(
    method: string,
    args?: Record<string, unknown> | Map<string, unknown>,
    options?: IoJobOptions,
  ): Promise<string>;

  /**
   * Receive output that Io prints outside `eval`: from calls, timers, detached
   * coroutines and actors, on any worker of this pool. While any listener is
   * subscribed, that output goes to the listeners instead of process.stdout.
   * Listeners are not awaited. One that throws, or returns a Promise that rejects,
   * does not stop the others or the pool: the thrown value is reported with
   * process.emitWarning as an IoOutputListenerWarning (code ERR_IO_OUTPUT_LISTENER,
   * the value as `cause`). Returns a function that unsubscribes.
   */
  onOutput(listener: (text: string) => unknown): () => void;

  /** Stop the workers and reject all queued and in-flight jobs. Safe to call repeatedly. */
  dispose(): Promise<void>;
}

/** @deprecated Use `IoPoolOptions`. The `loadIo` path argument takes precedence over `wasm`. */
export type LoadIoOptions = IoPoolOptions;

/**
 * Initialize the default pool used by `ioCall`, `ioEval` and `closeIo`, with the bundled Io WASM.
 * @deprecated Use `IoPool.load()`.
 */
export declare function loadIo(options?: LoadIoOptions): Promise<void>;
/**
 * Initialize the default pool with a compatible WASM filesystem path, or undefined for the bundled WASM.
 * @deprecated Use `IoPool.load({ wasm })`.
 */
export declare function loadIo(wasmPath: string | undefined, options?: LoadIoOptions): Promise<void>;

/**
 * Call a Lobby method on the default pool. Output goes to process.stdout. With
 * `concurrency: 1`, what a failed call printed is in its error message, as in 1.1.
 * @deprecated Use `IoPool#call()`.
 */
export declare function ioCall(
  method: string,
  args?: Record<string, unknown> | Map<string, unknown>,
  options?: IoJobOptions,
): Promise<string>;

/**
 * Evaluate source on the default pool.
 * @deprecated Use `IoPool#eval()`.
 */
export declare function ioEval(code: string, options?: IoJobOptions): Promise<IoEvalResult>;

/**
 * Stop the default pool and reject all queued and in-flight jobs. Safe to call repeatedly.
 * @deprecated Use `IoPool#dispose()`.
 */
export declare function closeIo(): Promise<void>;
