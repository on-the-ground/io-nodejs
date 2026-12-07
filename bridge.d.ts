/** A worker owns one Io VM and processes one public job at a time. */
export interface LoadIoOptions {
  /** Number of independent worker VMs. Defaults to 2. */
  workers?: number;
  /** Maximum number of jobs waiting for a worker. Defaults to 1000. */
  maxQueue?: number;
  /** Io files evaluated in order in each worker before it accepts jobs. */
  ioFiles?: string[];
  /** Milliseconds per VM time slice. Defaults to 0 (no time slicing). */
  timeSlice?: number;
  /**
   * Foreground job deadline in milliseconds, measured from dispatch.
   * Defaults to 0 (disabled). A timeout rejects with code ERR_IO_TIMEOUT.
   * Detached coroutines can keep running if the worker is reused.
   */
  timeoutMs?: number;
}

export interface IoEvalResult {
  /** 0 for success, 1 for an Io exception, -1 when the VM could not evaluate the source. */
  status: number;
  /** VM output with a leading REPL marker and one trailing newline removed. */
  output: string;
}

/** Initialize the pool with the bundled Io WASM. */
export declare function loadIo(options?: LoadIoOptions): Promise<void>;
/** Initialize with a compatible WASM filesystem path, or undefined for the bundled WASM. */
export declare function loadIo(wasmPath: string | undefined, options?: LoadIoOptions): Promise<void>;

/**
 * Call a method defined on Lobby with one Map argument. The result is the
 * return value's Io string representation. Nil returns an empty string.
 * Output from successful calls goes to worker stdout. An Io exception
 * rejects the promise with diagnostic details.
 */
export declare function ioCall(
  method: string,
  args?: Record<string, unknown> | Map<string, unknown>,
): Promise<string>;

/** Evaluate source on an available worker. Background output in that VM can be included. */
export declare function ioEval(code: string): Promise<IoEvalResult>;

/** Stop the workers and reject all queued and in-flight jobs. Safe to call repeatedly. */
export declare function closeIo(): Promise<void>;
