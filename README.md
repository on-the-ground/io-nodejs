# io-nodejs-bridge

Embed the [Io language](https://iolanguage.org/) in Node.js. This bridge uses the
WASM runtime and JavaScript bindings from [`@iolanguage/io`](https://www.npmjs.com/package/@iolanguage/io).
Each Node worker owns an independent Io VM. Public jobs queue in the pool and
each worker runs one public job at a time.

## Installation

```bash
npm install @on-the-ground/io-nodejs
```

Requires Node.js 18 or newer. The upstream dependency provides the default
`io_browser.wasm`.

## Usage

```js
import { loadIo, ioCall, ioEval, closeIo } from '@on-the-ground/io-nodejs';

await loadIo({
    workers: 4,
    ioFiles: ['./domain.io'],
    timeSlice: 20,
});

try {
    const greeting = await ioCall('greet', { name: 'Ada' });
    console.log(greeting); // Hello, Ada
    const { status, output } = await ioEval('2 + 2');
    console.log(status, output); // 0 4
} finally {
    await closeIo();
}
```

```io
// domain.io
Lobby greet := method(args,
    "Hello, " .. args at("name")
)
```

For example, after loading your domain methods, an Express route can call them
with a structured argument object:

```js
app.post('/orders', async (req, res, next) => {
    try {
        const result = await ioCall('placeOrder', req.body);
        res.json(JSON.parse(result));
    } catch (error) {
        next(error);
    }
});
```

## Concurrency

A JS Promise `await` parks the awaiting Io coroutine. Other runnable coroutines
in the same VM can make progress while the Promise is pending. Actor methods can
await JS Promises directly. Use an `@` Future as the result and it will wait when
used. An uncaught exception in an actor does not propagate into the sender's
`try`, so catch failures in the actor when its caller needs a result.

```io
Worker := Object clone do(
    compute := method(n,
        jsfunction("return Promise.resolve(arguments[0] * 2)") call(n) await
    )
)
result := Worker @compute(21)
result + 1 // waits for the actor if needed, then returns 43
```

Each worker has its own Lobby and actor queues. A public `ioCall` or `ioEval`
stays on one worker until it finishes. Calls may go to different workers, so
load definitions in each VM with `ioFiles` and pass request state as arguments.
JS interop runs in the Io worker's JS context. Set `timeSlice` to let JS timers
and messages on that worker run during a long CPU-bound evaluation.

## API

### `loadIo([wasmPath], [options])`

Run once before submitting jobs. Pass an options object as the first argument
to use the bundled WASM, or pass a filesystem path to a WASM build that
supports the upstream scheduler. A failed initialization cleans up all workers
created for that load.

| Option | Default | Meaning |
| --- | --- | --- |
| `workers` | `2` | Number of independent worker VMs. |
| `maxQueue` | `1000` | Maximum number of jobs waiting for a worker. Excess submissions reject. |
| `ioFiles` | `[]` | Paths to Io source files loaded in order on every worker. |
| `timeSlice` | `0` | Maximum uninterrupted evaluation time per scheduler slice, in ms. Zero disables time slicing. |
| `timeoutMs` | `0` | Foreground deadline after dispatch, in ms. Zero disables the deadline. |

### `ioCall(method, args = {}): Promise<string>`

Calls a method defined directly on Lobby with one Io Map argument. Pass a
JavaScript object or Map and read fields in Io with `args at("key")`. Keep
method names fixed in application code, or use an explicit allowlist when
routing user input to methods.

The result is the Io string representation of the final value, with `nil`
represented as an empty string. On success, the evaluation's printed output
goes to worker stdout. On failure, the caller receives the error and its Io
backtrace through the rejected Promise. Output from detached coroutines can
still reach worker stdout independently.

### `ioEval(code): Promise<{ status, output }>`

Evaluates Io source. Status `0` means success, `1` is an Io exception, and `-1`
means the VM could not run the evaluation. The output strips a leading REPL
marker and one trailing newline. It can contain output from other coroutines
in that VM while the evaluation is active.

### `closeIo(): Promise<void>`

Terminates the workers and rejects all queued and in-flight jobs. A subsequent
`loadIo` starts with fresh VMs and a fresh queue.

### Deadlines

A timed-out caller receives an error with code `ERR_IO_TIMEOUT`. The pool
interrupts the foreground evaluation and holds the worker slot until it
settles. If the worker cannot receive the interrupt or the evaluation has not
settled after `max(250 ms, 2 × timeSlice)` (capped at Node's timer limit), the pool
replaces the worker. A replacement starts with fresh state and reloads its
`ioFiles`. If a replacement fails to start, the remaining workers continue
serving jobs. To recreate the full pool, await `closeIo()` before calling
`loadIo()` again.

A foreground interrupt leaves detached Io coroutines running on a reused VM.
Those coroutines can still perform effects or mutate the worker's state.
When the entire VM must be discarded, call `closeIo()` and await a fresh
`loadIo()`.

## Migrating from 0.3

- Use the bundled WASM by omitting the path, or rebuild your custom WASM against
  the upstream scheduler ABI.
- Remove the old yielding helper from `ioFiles`. Use `timeSlice` for responsiveness
  during CPU-bound evaluations.
- Define callable methods directly on Lobby. Await JS Promises inside those
  methods before returning their values to `ioCall`. A returned Future is
  rendered as text by the bridge.
- Return data from the Lobby method used by `ioCall`. Use `println` for diagnostics.
  An uncaught exception after an `await` rejects the call.
- Await `closeIo()` before restarting the pool. Outstanding jobs reject when it
  closes.

## Tests

```sh
npm ci
npm test
```

The tests exercise the public API with real Node workers and the bundled WASM.

## Bridge values

The upstream bridge copies JS arrays and sets as Io Lists and Maps as Io Maps.
Nested plain JS objects are accessible through the JS bridge, for example
`args at("metadata") get("label")`. Promises and thenables created in the
worker's JS context become Io Futures. Arguments submitted to the pool also
have to cross Node's worker message boundary, so pass worker-cloneable data.

## License

This bridge is MIT. See the Io language project for the upstream runtime license.
