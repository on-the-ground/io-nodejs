/**
 * @on-the-ground/io-nodejs — Worker pool API
 *
 * Each worker runs an independent Io VM (WASM instance).
 * All calls are serialized per-worker; concurrent calls queue and drain automatically.
 */

/** Result returned by {@link ioEval}. */
export interface IoEvalResult {
  /** `0` = success, `1` = uncaught Io exception, `-1` = input too long */
  status: number;
  /** Captured stdout including the REPL `==> value` line for the last expression. */
  output: string;
}

/**
 * Initialize the worker pool. Must be called once before any other API.
 *
 * @param wasmPath  - Absolute or relative path to `io_browser.wasm`.
 * @param options.workers   - Number of worker threads (default: `1`).
 * @param options.maxQueue  - Max pending jobs before back-pressure rejection (default: `1000`).
 * @param options.ioFiles   - Io source files evaluated at startup in each worker (e.g. `"js-yielder.io"`).
 *
 * @example
 * // single worker — equivalent to direct bridge usage
 * await loadIo('/path/to/io.wasm');
 *
 * // four workers, custom queue limit, preload JSYielder
 * await loadIo('/path/to/io.wasm', {
 *     workers: 4,
 *     maxQueue: 500,
 *     ioFiles: ['js-yielder.io'],
 * });
 */
export declare function loadIo(
  wasmPath: string,
  options?: {
    workers?: number;
    maxQueue?: number;
    ioFiles?: string[];
  }
): Promise<void>;

/**
 * Call an Io Lobby method with a single structured argument object.
 *
 * The call is dispatched to the next idle worker. If all workers are busy
 * the job is queued and the returned Promise resolves when a worker picks it up.
 *
 * Rejects with `"Queue full (max N)"` if the pending job count reaches `maxQueue`.
 *
 * Both sides must follow the single-object args convention:
 * ```ts
 * // JS caller
 * const result = await ioCall('placeOrder', { userId: 1, items: [] });
 * ```
 * ```io
 * // Io implementer
 * Lobby placeOrder := method(args,
 *     userId := args get("userId")
 *     ...
 * )
 * ```
 *
 * @param method - Lobby method name.
 * @param args   - Plain JS object. Defaults to `{}`.
 * @returns The last Io expression value with `"==> "` prefix stripped.
 * @throws if the Io method raises an uncaught exception, or the queue is full.
 */
export declare function ioCall(
  method: string,
  args?: Record<string, unknown>
): Promise<string>;

/**
 * Evaluate raw Io code on any available worker.
 * Queues if all workers are busy; rejects if the queue is full.
 *
 * @param code - Io source code to evaluate.
 * @returns Resolves with `{ status, output }`.
 */
export declare function ioEval(code: string): Promise<IoEvalResult>;
