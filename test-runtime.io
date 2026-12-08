// A test can hold and settle a Promise inside the real worker.
Lobby hostGate := method(channel, name,
    jsfunction("
        const [channel, name] = arguments;
        return new Promise((resolve, reject) => {
            const port = new BroadcastChannel(channel);
            port.onmessage = ({ data }) => {
                if (data.release !== name) return;
                port.close();
                if (data.error) reject(new Error(data.error));
                else resolve(data.value);
            };
            port.postMessage('waiting ' + name);
        });
    ") call(channel, name)
)

Lobby hostNotify := method(channel, message,
    jsfunction("
        const port = new BroadcastChannel(arguments[0]);
        port.postMessage(arguments[1]);
        port.close();
    ") call(channel, message)
)

Lobby SchedulerProbeA := Object clone do(
    run := method(channel,
        r := nil
        e := try(r = Lobby hostGate(channel, "A") await)
        Lobby hostNotify(channel, "A resumed")
        if(e, e error, r asString)
    )
)

Lobby SchedulerProbeB := Object clone do(
    run := method(channel,
        Lobby hostGate(channel, "B") await
        Lobby hostNotify(channel, "B completed")
        7
    )
)

Lobby schedulerProbe := method(args,
    channel := args at("channel")
    b := SchedulerProbeB @run(channel)
    a := SchedulerProbeA @run(channel)
    a .. "|" .. b asString
)

Lobby detachedCount := 0
Lobby leaveDetached := method(args,
    channel := args at("channel")
    coroDoLater(
        Lobby hostGate(channel, "detached") await
        Lobby detachedCount = Lobby detachedCount + 1
        "prior job log" println
        Lobby hostNotify(channel, "detached printed")
    )
    "first result"
)

Lobby awaitNext := method(args,
    Lobby hostGate(args at("channel"), "next") await
    7
)

Lobby logAndReturn := method(args, "own log" println; args at("value"))
Lobby returnNil := method(args, nil)
Lobby plainValue := 5
Lobby failWithDiagnostic := method(args,
    "before failure" println
    Exception raise("fixture validation detail")
)
Lobby exitDetached := method(args,
    channel := args at("channel")
    coroDoLater(
        Lobby hostGate(channel, "exit") await
        Lobby hostNotify(channel, "detached exiting")
        System exit(3)
    )
    "first result"
)
Lobby serializedArgs := method(args,
    v := jsfunction("return { then(resolve) { resolve(42) } }") call await
    (args at("items") size) .. "|" .. args at("metadata") get("label") .. "|" .. v asString
)
Lobby neverSettles := method(args, jsfunction("return new Promise(() => {})") call await)
Lobby timeoutWithDetached := method(args, leaveDetached(args); neverSettles(args))
Lobby spin := method(args, loop(nil))
# Blocks the worker thread in a synchronous host call that terminate() cannot cut short.
Lobby blockHost := method(args,
    jsfunction("process.getBuiltinModule('node:child_process').spawnSync(process.execPath, ['-e', arguments[0]]); return 1") call(args at("script")))

Lobby tickDuringEval := method(args,
    jsfunction("globalThis.tickCount = 0; globalThis.tickTimer = setInterval(() => tickCount++, 1)") call
    for(i, 1, 1000000, i * i)
    jsfunction("clearInterval(tickTimer); return tickCount") call
)

// Concurrent-call fixtures (test-concurrency.mjs)
Lobby gated := method(args,
    channel := args at("channel")
    name := args at("name")
    r := Lobby hostGate(channel, name) await
    Lobby hostNotify(channel, name .. " done")
    r asString
)
Lobby echo := method(args, args at("value"))
Lobby remember := method(args, Lobby remembered := args at("value"); "ok")
Lobby recall := method(args, if(Lobby hasLocalSlot("remembered"), Lobby remembered, "missing"))
Lobby counter := 0
Lobby incrementAcrossAwait := method(args,
    seen := Lobby counter
    Lobby hostGate(args at("channel"), args at("name")) await
    Lobby counter = seen + 1
    Lobby counter
)
Lobby printAfterGate := method(args,
    Lobby hostGate(args at("channel"), args at("name")) await
    "call log" println
    "call done"
)
Lobby evalRanBefore := method(args, Lobby hasLocalSlot("evalRan") asString)
Lobby mutateAfterGate := method(args,
    Lobby hostGate(args at("channel"), args at("name")) await
    Lobby lateMutation := "applied"
    "late value"
)
Lobby exitAfterGate := method(args,
    Lobby hostGate(args at("channel"), args at("name")) await
    System exit(5)
)
Lobby crashAfterGate := method(args,
    Lobby hostGate(args at("channel"), args at("name")) await
    jsfunction("process.exit(9)") call
)
Lobby multiline := method(args, "one\ntwo\n")
Lobby methodCalls := 0
Lobby returnMethod := method(args, method(Lobby methodCalls = Lobby methodCalls + 1; 42))
Lobby printText := method(args, args at("text") print; "printed")
Lobby outputBufferLength := method(args,
    jsfunction("return globalThis[Symbol.for('@on-the-ground/io-nodejs/outputBufferLength')]()") call
)
Lobby bigResult := method(args, "x" repeated(args at("size")))
Lobby failBig := method(args, Exception raise("x" repeated(128 * 1024)))
Lobby failNil := method(args, Exception raise(nil))
// The comparator runs inside C qsort, where a time slice cannot return to JS.
Lobby sortForever := method(args, list(2, 1) sortBy(block(a, b, loop(nil); a < b)))
Lobby failNested := method(args, failNestedInner(args))
Lobby failNestedInner := method(args, Exception raise("nested failure"))
Lobby failAfterAwait := method(args,
    jsfunction("return Promise.resolve(1)") call await
    Exception raise("failure after await")
)
