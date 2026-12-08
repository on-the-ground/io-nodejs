# @on-the-ground/io-nodejs

Embed the [Io language](https://iolanguage.org/) in Node.js. This bridge uses the
WASM runtime and JavaScript bindings from [`@iolanguage/io`](https://www.npmjs.com/package/@iolanguage/io).
Each Node worker owns an independent Io VM. Public jobs queue in the pool. By
default each worker runs one public job at a time; with `concurrency` it can run
several calls at once as separate Io coroutines. Each `IoPool` is independent, so
a process can run several pools with different files and options.

## Installation

```bash
npm install @on-the-ground/io-nodejs
```

Requires Node.js 18 or newer. The upstream dependency provides the default
`io_browser.wasm`.

## Usage

```js
import { IoPool } from '@on-the-ground/io-nodejs';

const io = await IoPool.load({
    workers: 4,
    ioFiles: ['./domain.io'],
    timeSlice: 20,
});

try {
    const greeting = await io.call('greet', { name: 'Ada' });
    console.log(greeting); // Hello, Ada
    const { status, output } = await io.eval('2 + 2');
    console.log(status, output); // 0 4
} finally {
    await io.dispose();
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
        const result = await io.call('placeOrder', req.body);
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

Each worker has its own Lobby and actor queues. A `call` or `eval`
stays on one worker until it finishes. Calls may go to different workers, so
load definitions in each VM with `ioFiles` and pass request state as arguments.
JS interop runs in the Io worker's JS context. Set `timeSlice` to let JS timers
and messages on that worker run during a long CPU-bound evaluation.

### Where Io cannot wait

A coroutine can wait almost anywhere, including inside `foreach`, `while`,
`map` and other blocks. It cannot suspend while the C or JS code that ran the
block is still on the stack. There, a wait that has to suspend raises
`can't wait or switch coroutines here` (from a JS callback the error currently
reads `JS error in call`). That includes `wait`, `yield`, awaiting a JS Promise
(even one that JS has already resolved, until Io has seen it settle), and using
an `@` result that is not ready yet. Awaiting a future that has already settled
does not suspend and works. Two cases (`sortInPlace(expr)` is not one: it
computes the keys before it sorts):

- The comparator of `sortBy` and `sortInPlaceBy`. C's sort runs the block and
  needs the answer before it can continue.
- An Io block that JS calls while an Io-to-JS call is still running: an array
  callback, a comparator, a `JSON.stringify` replacer, and also an
  `EventEmitter` listener that `emit()` runs during that call, even if JS
  ignores its result. A block that JS runs later, from a timer or another
  task, can wait.

So callbacks that C or JS runs during a call should never wait: do the I/O first and compute
afterwards. This also applies to code that only looks synchronous. A lazy getter
that loads on first use fails only when its cache is cold:

```io
User score := method(if(cached isNil, cached = fetchScore(id)); cached)

users sortBy(block(a, b, a score < b score))      // fails when a score is not cached
users foreach(u, u score)                         // load first, outside the comparator
users sortBy(block(a, b, a score < b score))      // then sort
```

`timeSlice` cannot help there either. A slice hands control back to JS by
pausing the coroutine, so an endless loop inside such a callback blocks the
worker thread until the worker is replaced (see [Deadlines](#deadlines)).

### Several calls per worker

By default (`concurrency: 1`) a worker runs one public job at a time. With
`concurrency: N`, a worker runs up to N calls at once, each in its own Io
coroutine. While one call awaits a JS Promise (a database query, an HTTP
request), the others keep running in the same VM, so an I/O-bound service needs
fewer workers.

```js
const io = await IoPool.load({ workers: 2, concurrency: 16, ioFiles: ['./domain.io'] });
```

Overlapping calls interleave at every `await`, so a call that reads Lobby state,
awaits, and writes it back can lose another call's update. Calls that share
VM-local state should pass a `key`:

```js
await io.call('addToCart', { userId, sku }, { key: `cart:${userId}` });
```

Jobs with the same key always go to the same worker and run one at a time, in
submission order. Jobs without a key go to the least busy worker and carry no
guarantee about which VM's state they see. Keys pin jobs with `concurrency: 1` as
well. If a worker is replaced after a crash or VM exit, its keys move to the
replacement, which starts with fresh state.

`eval` always runs alone on its worker: it waits until the calls in flight there
finish, and later jobs for that worker wait for it. Its `output` therefore never
contains the output of a concurrent call, though output from detached coroutines
can still appear. Concurrent calls print as they run, including output printed
before a failure (see [`onOutput`](#onoutputlistener---void)). The VM only clears its output buffer when an
evaluation starts, so a worker that runs nothing but concurrent calls runs an
empty evaluation once about 64 KiB of output has been printed. Jobs sent to it
meanwhile wait for that evaluation to finish.

## API

### `IoPool.load([options]): Promise<IoPool>`

Starts the workers and resolves once every worker has loaded its VM and
`ioFiles`. A failed load cleans up all workers it created. Pools do not share
workers, queues, options or output listeners, and disposing one leaves the
others running.

| Option | Default | Meaning |
| --- | --- | --- |
| `wasm` | bundled | Filesystem path or `file:` URL of a WASM build that supports the upstream scheduler. |
| `workers` | `2` | Number of independent worker VMs. |
| `maxQueue` | `1000` | Maximum number of jobs waiting for a worker. Excess submissions reject. |
| `ioFiles` | `[]` | Paths to Io source files loaded in order on every worker. |
| `timeSlice` | `0` | Maximum uninterrupted evaluation time per scheduler slice, in ms. Zero disables time slicing. |
| `timeoutMs` | `0` | Deadline after dispatch, in ms. Zero disables the deadline. See [Deadlines](#deadlines). |
| `concurrency` | `1` | Maximum calls in flight per worker. See [Several calls per worker](#several-calls-per-worker). |

### `call(method, args = {}, { key } = {}): Promise<string>`

Calls a method defined directly on Lobby with one Io Map argument. Pass a
JavaScript object or Map and read fields in Io with `args at("key")`. Keep
method names fixed in application code, or use an explicit allowlist when
routing user input to methods.

The result is the Io string representation of the final value, with `nil`
represented as an empty string. What the call prints goes to
[`onOutput`](#onoutputlistener---void) before the call settles, whether it
succeeds or fails, with any `concurrency`. On failure, the rejected Promise
carries only the Io exception and its backtrace, in full with `concurrency: 1`.
Above 1 the error crosses the 64 KiB JS bridge buffer; one that does not fit
is cut to its first 1 KiB of UTF-8, at a character boundary, followed by a note
giving its size. Results and errors cross as UTF-8, so non-ASCII text arrives
intact. Neither goes through Io methods an application may override for output,
such as `Sequence print`.

The method name and args are copied into the VM through a 64 KiB JS bridge
buffer, and so is the result. If they do not fit, the call rejects with a
`RangeError` whose `code` is `ERR_IO_ARGS_TOO_LARGE` (nothing ran) or
`ERR_IO_RESULT_TOO_LARGE` (the method ran). Pass large data by reference, for
example a key that the Io method uses to load it.

### `eval(code, { key } = {}): Promise<{ status, output }>`

Evaluates Io source on a worker that has no other job in flight. Status `0` means success, `1` is an Io exception, and `-1`
means the VM could not run the evaluation, for example when the source is longer
than 65535 bytes. The output strips a leading REPL
marker and one trailing newline. It can contain output from other coroutines
in that VM while the evaluation is active.

### `onOutput(listener): () => void`

Receives what Io prints outside `eval`, on any worker of the pool: output of
calls, timers, detached coroutines and actors. While at least one listener is
subscribed, that output goes to the listeners instead of `process.stdout`;
with none, it is written to `process.stdout`. Returns a function that
unsubscribes. Output that JS code in a worker writes itself (`console.log`)
does not pass through here.

Listeners are called in order and are not awaited. A listener that throws, or
returns a Promise that rejects, does not stop the other listeners, the call, or
the pool. Its error, whatever value was thrown, is reported with
`process.emitWarning` as an `IoOutputListenerWarning` with code
`ERR_IO_OUTPUT_LISTENER`, and the thrown value as its `cause`.

```js
const unsubscribe = io.onOutput(text => logger.info(text.trimEnd()));
```

### `dispose(): Promise<void>`

Terminates the pool's workers and rejects its queued and in-flight jobs. Safe
to call repeatedly. Later `call` and `eval` reject; load a new pool to start
again.

### `loadIo`, `ioCall`, `ioEval`, `closeIo` (deprecated)

The module-level functions from 1.1 still work and will be removed in 2.0. They
drive one default pool, which can run next to `IoPool` instances:
`loadIo([wasmPath], [options])` loads it (and throws if it is already loaded),
`ioCall` and `ioEval` submit to it, and `closeIo()` disposes it so that
`loadIo` can load it again. Its output always goes to `process.stdout`. As in
1.1, when a call fails with `concurrency: 1`, what it printed is put in the
error message instead of on `process.stdout`, and the message is the same text
1.1 gave.

### Deadlines

A timed-out caller receives an error with code `ERR_IO_TIMEOUT`. The pool
interrupts the foreground evaluation and holds the worker slot until it
settles. If the worker cannot receive the interrupt or the evaluation has not
settled after `max(250 ms, 2 × timeSlice)` (capped at Node's timer limit), the pool
replaces the worker. A replacement starts with fresh state and reloads its
`ioFiles`. If a replacement fails to start, the remaining workers continue
serving jobs. To recreate the full pool, await `dispose()` and load a new one.

A foreground interrupt leaves detached Io coroutines running on a reused VM.
Those coroutines can still perform effects or mutate the worker's state.
When the entire VM must be discarded, dispose the pool and load a new one.

With `concurrency` above 1, a call runs in a background coroutine, which the VM
cannot interrupt. The deadline then applies to the caller only: the call is
rejected with `ERR_IO_TIMEOUT`, but it keeps running, and it keeps its slot on
the worker until Io finishes it. A late completion can still change VM state or
perform effects, but it never settles the timed-out call again and is never
returned to another call. A call parked on a Promise that never settles holds
its slot until the pool is closed or the worker is replaced, so make host
Promises time out on their own (for example with `AbortSignal.timeout`).

The pool replaces a worker, rejecting the other calls in flight on it, when:

- every slot is held by a call that has timed out,
- a timed-out call keeps a queued job waiting for another `timeoutMs`: a later
  call with the same `key`, or an `eval`, which needs an idle worker. The
  queued job then runs on the replacement, after the timed-out call has
  stopped, so calls with one key never overlap, or
- the worker does not answer a liveness check within `max(250 ms, 2 × timeSlice)`
  after one of its calls timed out. That happens when Io computes without ever
  waiting and there is no `timeSlice`, or inside a callback such as a `sortBy`
  comparator, where a time slice cannot return control to JS.

A worker that still answers and has free slots keeps its state.

Terminating a worker stops Io but cannot cut short a synchronous host call
that is still running on its thread, such as `child_process.spawnSync`. The
replacement serves unkeyed jobs at once, but jobs with a `key` of that worker
wait until the old worker has exited, so calls with one key never overlap. If
it has not exited within `max(timeoutMs, 250 ms, 2 × timeSlice)`, those jobs,
and new ones, reject with code `ERR_IO_WORKER_STOPPING` until it does. With
`timeoutMs: 0` there are no deadlines, so none of this applies.

If a VM exits (`System exit`) or its worker crashes, every job in flight on that
worker is rejected and the worker is replaced. `dispose()` rejects every job in
flight and queued.

## Migrating from `loadIo`

| 1.1 | Now |
| --- | --- |
| `await loadIo(options)` | `const io = await IoPool.load(options)` |
| `await loadIo(path, options)` | `IoPool.load({ ...options, wasm: path })` |
| `ioCall(method, args, { key })` | `io.call(method, args, { key })` |
| `ioEval(code, { key })` | `io.eval(code, { key })` |
| `closeIo()` | `io.dispose()` |
| output on `process.stdout` | `io.onOutput(listener)`, or `process.stdout` with no listener |

Pass the pool to the code that uses it instead of relying on module state.
Upstream `@iolanguage/io` made the same move in 2026.11.20, when it replaced its
global `loadIo()` and `ioEval()` with `Io.load()` instances.

## Migrating from 0.3

- Use the bundled WASM by omitting the path, or rebuild your custom WASM against
  the upstream scheduler ABI.
- Remove the old yielding helper from `ioFiles`. Use `timeSlice` for responsiveness
  during CPU-bound evaluations.
- Define callable methods directly on Lobby. Await JS Promises inside those
  methods before returning their values to `call`. A returned Future is
  rendered as text by the bridge.
- Return data from the Lobby method used by `call`. Use `println` for diagnostics.
  An uncaught exception after an `await` rejects the call.
- Await `dispose()` before starting a replacement pool. Outstanding jobs reject when it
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
Values copied by the bridge share one 64 KiB buffer per crossing (see
[`call`](#callmethod-args----key----promisestring)).

## License

This bridge is MIT. See the Io language project for the upstream runtime license.
