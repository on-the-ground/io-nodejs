# @on-the-ground/io-nodejs

Embed the [Io language](https://iolanguage.org/) in Node.js. This bridge uses the
WASM runtime and JavaScript bindings from [`@iolanguage/io`](https://www.npmjs.com/package/@iolanguage/io).
Each Node worker owns an independent Io VM. Public jobs queue in the pool. By
default each worker runs one public job at a time; with `concurrency` it can run
several `ioCall` jobs at once as separate Io coroutines.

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
`concurrency: N`, a worker runs up to N `ioCall` jobs at once, each in its own Io
coroutine. While one call awaits a JS Promise (a database query, an HTTP
request), the others keep running in the same VM, so an I/O-bound service needs
fewer workers.

```js
await loadIo({ workers: 2, concurrency: 16, ioFiles: ['./domain.io'] });
```

Overlapping calls interleave at every `await`, so a call that reads Lobby state,
awaits, and writes it back can lose another call's update. Calls that share
VM-local state should pass a `key`:

```js
await ioCall('addToCart', { userId, sku }, { key: `cart:${userId}` });
```

Jobs with the same key always go to the same worker and run one at a time, in
submission order. Jobs without a key go to the least busy worker and carry no
guarantee about which VM's state they see. Keys pin jobs with `concurrency: 1` as
well. If a worker is replaced after a crash or VM exit, its keys move to the
replacement, which starts with fresh state.

`ioEval` always runs alone on its worker: it waits until the calls in flight there
finish, and later jobs for that worker wait for it. Its `output` therefore never
contains the output of a concurrent call, though output from detached coroutines
can still appear. Concurrent calls print to worker stdout as they run, including
output printed before a failure. The VM only clears its output buffer when an
evaluation starts, so a worker that runs nothing but concurrent calls runs an
empty evaluation once about 64 KiB of output has been printed. Jobs sent to it
meanwhile wait for that evaluation to finish.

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
| `timeoutMs` | `0` | Deadline after dispatch, in ms. Zero disables the deadline. See [Deadlines](#deadlines). |
| `concurrency` | `1` | Maximum `ioCall` jobs in flight per worker. See [Several calls per worker](#several-calls-per-worker). |

### `ioCall(method, args = {}, { key } = {}): Promise<string>`

Calls a method defined directly on Lobby with one Io Map argument. Pass a
JavaScript object or Map and read fields in Io with `args at("key")`. Keep
method names fixed in application code, or use an explicit allowlist when
routing user input to methods.

The result is the Io string representation of the final value, with `nil`
represented as an empty string. On success, the evaluation's printed output
goes to worker stdout. On failure, the caller receives the error and its Io
backtrace through the rejected Promise. Output from detached coroutines can
still reach worker stdout independently.

The method name and args are copied into the VM through a 64 KiB JS bridge
buffer, and so is the result. If they do not fit, the call rejects with a
`RangeError` whose `code` is `ERR_IO_ARGS_TOO_LARGE` (nothing ran) or
`ERR_IO_RESULT_TOO_LARGE` (the method ran). Pass large data by reference, for
example a key that the Io method uses to load it.

### `ioEval(code, { key } = {}): Promise<{ status, output }>`

Evaluates Io source on a worker that has no other job in flight. Status `0` means success, `1` is an Io exception, and `-1`
means the VM could not run the evaluation, for example when the source is longer
than 65535 bytes. The output strips a leading REPL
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
  call with the same `key`, or an `ioEval`, which needs an idle worker. The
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
worker is rejected and the worker is replaced. `closeIo()` rejects every job in
flight and queued.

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
Values copied by the bridge share one 64 KiB buffer per crossing (see
[`ioCall`](#iocallmethod-args----key----promisestring)).

## License

This bridge is MIT. See the Io language project for the upstream runtime license.
