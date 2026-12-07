import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadIo, ioCall, ioEval, closeIo } from "./bridge.mjs";
// import { Daemon } from "@on-the-ground/daemonizer"


const __dirname = dirname(fileURLToPath(import.meta.url));
const WASM = "/opt/io/browser/io_browser.wasm";

await loadIo(WASM, {
    ioFiles: [
        join(__dirname, "js-yielder.io"),
        join(__dirname, "test-future.io"),
    ],
    workers: 2,
});
console.log("test-future.io loaded.\n");

async function test() {

    // let controller = new AbortController();
    // const daemon = new Daemon(controller.signal, async (_signal, event) => {
    //     await new Promise((r) => setTimeout(r, 1000));
    //     console.log("tick:", event);
    // }, 100);

    // for (let i = 1; i <= 20; i++) {
    //     await daemon.pushEvent(i);
    // }

    const start = Date.now();
    console.log(start, "Calling sleep...");
    const p1 = ioEval(`        sleep(5000)        `);
    const p2 = ioCall("sleepFromJS", { ms: 5000 });
    const v = await Promise.all([p1, p2]);
    const end = Date.now();
    console.log(end, "Woke up!, total elapsed:", end - start, "ms"  );
    console.log("Elapsed Seconds:", v);

    // controller.abort();
}

test().catch(console.error).finally(closeIo);