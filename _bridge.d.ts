/**
 * @on-the-ground/io-nodejs — Type declarations
 */

/**
 * A JS Proxy over an Io object.
 *
 * Property access sends the property name as a message to the Io object
 * and returns the deserialized result. The proxy is also callable, which
 * sends the "call" message.
 *
 * @example
 * await ioEval('Lobby greet := method(name, "Hello, " .. name)');
 * const result = io.lobby.greet("world"); // sends "greet" message
 */
export interface IoProxy {
  /** Raw WASM handle — do not use directly. */
  readonly __ioHandle: number;
  /** Invoke the Io object as a callable (sends "call" message). */
  (...args: unknown[]): unknown;
  /** Send any message by property access. */
  [prop: string]: unknown;
}

/** Result returned by {@link ioEval}. */
export interface IoEvalResult {
  /**
   * Evaluation status.
   * - `0`  — success
   * - `1`  — uncaught Io exception
   * - `-1` — input too long
   */
  status: number;
  /**
   * The last expression value as a string, with the REPL `==> ` prefix
   * stripped. Any stdout written by the code (e.g. `println`) is
   * prepended before this value.
   */
  output: string;
}

/**
 * The `io` object is the primary entry point for communicating with the Io VM.
 */
export declare const io: {
  /**
   * JS Proxy over the Io Lobby — the global namespace of the Io VM.
   * Property access sends a message to Lobby and returns the result.
   * @throws if the VM has not been loaded yet.
   */
  readonly lobby: IoProxy;

  /**
   * Low-level message send to an arbitrary Io object by handle.
   * @param handle - An {@link IoProxy} or a raw integer handle.
   * @param msg    - Message name to send.
   * @param args   - Arguments serialized across the bridge.
   */
  send(handle: IoProxy | number, msg: string, ...args: unknown[]): unknown;
};

/**
 * Load and initialize the Io VM from a `.wasm` file path.
 * Must be called exactly once before using any other API.
 *
 * Runs `_initialize()` (WASI reactor bootstrap) then `io_init()`.
 *
 * @param wasmPath - Absolute or relative path to `io_browser.wasm`.
 */
export declare function loadIo(wasmPath: string): Promise<void>;

/**
 * Evaluate a string of Io code inside the VM.
 *
 * Always returns a Promise. When the Io VM suspends waiting for a JS Promise
 * (`FRAME_STATE_AWAIT_JS`, status=2), the returned Promise resolves only after
 * the entire async chain completes and `io_resume_eval()` finishes.
 *
 * @param code - Io source code to evaluate.
 * @returns Resolves with `{ status, output }` on completion.
 *
 * @example
 * const { output } = await ioEval('"hello" .. " world"');
 * console.log(output); // ==> hello world
 */
export declare function ioEval(code: string): Promise<IoEvalResult>;

/**
 * Call an async-capable Io Lobby method with a single structured argument object.
 *
 * ## Convention — both sides must follow this:
 *
 * **JS caller (adapter layer):**
 * ```ts
 * const result = await ioCall("placeOrder", { userId: 1, items: [...] });
 * ```
 *
 * **Io implementer (domain layer):**
 * ```io
 * Lobby placeOrder := method(args,
 *     userId := args at("userId")
 *     ...
 * )
 * ```
 *
 * Args are serialized through the official bridge_buf binary format, so nested
 * objects and arrays are handled correctly.
 *
 * @param method - Lobby method name to invoke.
 * @param args   - Plain JS object passed as the sole argument. Defaults to `{}`.
 * @returns The last expression value from Io.
 * @throws if the Io method raises an uncaught exception (status=1).
 */
export declare function ioCall(method: string, args?: Record<string, unknown>): Promise<string>;
