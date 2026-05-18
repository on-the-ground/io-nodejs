// js-yielder.io
// Singleton background actor that guarantees a JS event loop trip
// at least every 100 ms.
//
// The entire Io world runs inside a single WASM instance. Any `await`
// suspends the whole VM (status=2) and hands control back to JS. Without
// an explicit yielder, a pure-Io loop with no I/O would starve Node.js
// timers, network callbacks, and other macrotask handlers.
//
// Usage (bootstrap, once):
//   doFile("js-yielder.io")
//   JSYielder @@start

JSYielder := Object clone do(
    _running := false

    clone := method(self)

    start := method(
        _running ifFalse(
            self _running := true
            loop(
                _running ifFalse(break)
                jsfunction("return new Promise(r => setTimeout(r, 100))") call await
            )
        )
    )

    stop := method(self _running := false)
)
