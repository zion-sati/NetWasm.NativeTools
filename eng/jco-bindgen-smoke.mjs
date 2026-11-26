#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const [bindgenPath, componentPath, outputPath, debugLogComponentPath] = process.argv.slice(2);
if (!bindgenPath || !componentPath || !outputPath) {
    throw new Error('Expected bindgen module, component fixture, and output paths.');
}

// Import the wrapper generated beside the newly built core Wasm. This avoids
// accidentally exercising the released @bytecodealliance/jco-transpile copy
// that pnpm installs for the Jco CLI while building the pinned source tree.
const { $init, generate } = await import(pathToFileURL(bindgenPath));
await $init;

const transpile = async (path) => generate(await readFile(path), {
    name: 'smoke',
    map: [],
    instantiation: { tag: 'async' },
    validLiftingOptimization: false,
    tracing: false,
    noNodejsCompat: false,
    noTypescript: false,
    tlaCompat: false,
    base64Cutoff: 5000,
    noNamespacedExports: false,
    multiMemory: false,
    bindgenEnableWasmExnref: true,
    strict: true,
    idlImports: false,
    asmjs: false,
});

const javascriptOf = (generated) => generated.files
    .filter(([name]) => name.endsWith('.js'))
    .map(([, contents]) => new TextDecoder().decode(contents))
    .join('\n');
await writeFile(outputPath, javascriptOf(await transpile(componentPath)), 'utf8');

// The bindings read JCO_DEBUG once, when they load. A host may refuse the read: Deno with a scoped --allow-env throws
// NotCapable from process.env. Such a host is not debugging, and the bindings must still load there.
if (debugLogComponentPath) {
    const read = javascriptOf(await transpile(debugLogComponentPath)).match(/const (\w+)Enabled = (.+);\n/);
    if (!read) {
        throw new Error('The debug-log component generated no JCO_DEBUG read.');
    }
    const refusing = {
        process: { get env() { throw new Error('NotCapable: Requires env access to "JCO_DEBUG"'); } },
    };
    for (const [context, expected] of [
        [refusing, false],
        [{ process: { env: { JCO_DEBUG: '1' } } }, true],
        [{ process: { env: {} } }, false],
        [{}, false],
    ]) {
        if (vm.runInNewContext(read[2], context) !== expected) {
            throw new Error(`The JCO_DEBUG read gave ${!expected} where ${expected} was expected.`);
        }
    }
}
