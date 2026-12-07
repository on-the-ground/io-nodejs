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

Lobby tickDuringEval := method(args,
    jsfunction("globalThis.tickCount = 0; globalThis.tickTimer = setInterval(() => tickCount++, 1)") call
    for(i, 1, 1000000, i * i)
    jsfunction("clearInterval(tickTimer); return tickCount") call
)
