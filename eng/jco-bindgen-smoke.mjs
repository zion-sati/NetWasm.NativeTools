#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception

import { Buffer } from 'node:buffer';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [transpilePath, componentPath, outputPath, guestWaitsPath] = process.argv.slice(2);
if (!transpilePath || !componentPath || !outputPath || !guestWaitsPath) {
    throw new Error('Expected transpile.js, the component fixture, the output and the guest-waits fixture paths.');
}

// Import the API built beside the new bindgen. This avoids accidentally exercising the released
// @bytecodealliance/jco-transpile copy that pnpm installs for the Jco CLI while building the pinned source tree.
const { transpileBytes } = await import(pathToFileURL(transpilePath));
const transpile = async (component) => (await transpileBytes(component, {
    name: 'smoke',
    instantiation: 'async',
    bindgenEnableWasmExnref: true,
    strict: true,
    wasiShim: false,
    quiet: true,
    emitTypescriptDeclarations: false,
    noComponentErrorWrapping: false,
})).files;
const failures = [];
const check = async (what, run) => {
    try {
        await run();
    } catch (error) {
        failures.push(`${what}: ${error?.message ?? error}`);
    }
};

const component = await readFile(componentPath);
const generated = await transpile(component);
const javascript = Buffer.from(generated['smoke.js']).toString('utf8');
await writeFile(outputPath, javascript, 'utf8');

// A host may refuse the read: Deno with a scoped --allow-env throws NotCapable from process.env.
await check('Bindings load without reading the environment', () => {
    if (javascript.includes('JCO_DEBUG')) {
        throw new Error('the bindings read JCO_DEBUG');
    }
});

// One list returned from a component holds at most 2^28 - 1 bytes, so the bindgen returns a core module that the
// component holds unchanged as a range of it.
await check('A core module of 256 MiB transpiles', async () => {
    const module = coreModuleOf(256 * 1024 * 1024);
    const files = await transpile(componentOf(module));
    if (Buffer.compare(Buffer.from(files['smoke.core.wasm']), Buffer.from(module)) !== 0) {
        throw new Error('the written core module differs from the one in the component');
    }
});

const waits = await transpile(await readFile(guestWaitsPath));
const directory = await mkdtemp(join(tmpdir(), 'jco-smoke-'));
try {
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await writeFile(join(directory, 'waits.js'), waits['smoke.js']);
    const { instantiate } = await import(pathToFileURL(join(directory, 'waits.js')));
    const createGuest = () => instantiate((path) => WebAssembly.compile(waits[path]), {});

    await check('An instance recognizes its declared errors, and only those', async () => {
        const guest = await createGuest();
        let declared;
        try {
            guest.fail();
        } catch (error) {
            declared = error;
        }
        const { isComponentError } = guest._util;
        const imitation = Object.assign(new Error(declared.message), { name: declared.name, payload: 7 });
        if (declared.payload !== 7 || !isComponentError(declared) || isComponentError(imitation)) {
            throw new Error('a declared error was not told from an error that looks like it');
        }
    });

    await check('A stream read completes with the values its source already supplied', async () => {
        const source = {
            async *[Symbol.asyncIterator]() {
                yield new Uint8Array([1, 2, 3, 4, 5]);
                await new Promise(() => {});
            },
        };
        let timer;
        const stalled = new Promise((resolve) => (timer = setTimeout(resolve, 5000, 'nothing within 5 seconds')));
        const count = await Promise.race([(await createGuest()).readRest(source), stalled]);
        clearTimeout(timer);
        if (count !== 3) {
            throw new Error(`the second read got ${count}, not the 3 bytes left`);
        }
    });

    await check('A yielded guest resumes without a clamped timer', async () => {
        const guest = await createGuest();
        const { setTimeout: original } = globalThis;
        let timers = 0;
        globalThis.setTimeout = (callback, delay, ...values) => {
            timers += !delay || delay <= 1 ? 1 : 0;
            return original(callback, delay, ...values);
        };
        try {
            await guest.yieldOften();
        } finally {
            globalThis.setTimeout = original;
        }
        // The runtime may schedule a few deadlock checks, but not one timer for each of the 64 yields.
        if (timers >= 64) {
            throw new Error(`${timers} timers for 64 yields`);
        }
    });
} finally {
    await rm(directory, { recursive: true });
}

if (failures.length > 0) {
    throw new Error(`Patched Jco bindgen smoke test failed:\n${failures.join('\n')}`);
}
// The stalled stream source leaves nothing that keeps the process alive, but a failed read would.
process.exit(0);

/** Encodes an unsigned LEB128 integer. */
function leb(value) {
    const bytes = [];
    do {
        const rest = Math.floor(value / 128);
        bytes.push((value % 128) | (rest > 0 ? 128 : 0));
        value = rest;
    } while (value > 0);
    return bytes;
}

/** A core module that is empty but for a custom section of `size` bytes. */
function coreModuleOf(size) {
    const name = [3, 112, 97, 100];
    const header = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(name.length + size), ...name];
    const module = new Uint8Array(header.length + size);
    module.set(header);
    return module;
}

/** A component that embeds and instantiates one core module. */
function componentOf(module) {
    const header = [0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0, 1, ...leb(module.length)];
    const instance = [2, 4, 1, 0, 0, 0];
    const result = new Uint8Array(header.length + module.length + instance.length);
    result.set(header);
    result.set(module, header.length);
    result.set(instance, header.length + module.length);
    return result;
}
