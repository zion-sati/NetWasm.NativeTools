#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception

import { Buffer } from 'node:buffer';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const [bindgenPath, componentPath, outputPath, debugLogComponentPath, transpilePath] = process.argv.slice(2);
if (!bindgenPath || !componentPath || !outputPath || !debugLogComponentPath || !transpilePath) {
    throw new Error('Expected bindgen module, component fixture, output, debug-log fixture and transpile.js paths.');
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
    .map(([name, contents]) => {
        if (contents.tag !== 'bytes') {
            throw new Error(`${name} came back as ${contents.tag}, not bytes.`);
        }
        return new TextDecoder().decode(contents.val);
    })
    .join('\n');
const component = await readFile(componentPath);
const generated = await transpile(componentPath);
await writeFile(outputPath, javascriptOf(generated), 'utf8');

// A core module the component holds unchanged comes back as its byte range in the component, not a copy, so its size
// is not limited by the Component Model's cap on one list returned from a component.
const ranges = generated.files.filter(([name]) => name.endsWith('.wasm'));
if (ranges.length === 0) {
    throw new Error('The component fixture generated no core module file.');
}
const rangeBytes = new Map();
for (const [name, contents] of ranges) {
    if (contents.tag !== 'component-range') {
        throw new Error(`${name} came back as ${contents.tag}, not as a range of the component.`);
    }
    const start = Number(contents.val.offset);
    const bytes = component.subarray(start, start + Number(contents.val.length));
    if (!WebAssembly.validate(bytes)) {
        throw new Error(`${name}'s range of the component is not a valid core module.`);
    }
    rangeBytes.set(name, bytes);
}

// jco-transpile's compiled API turns each range back into the module's bytes.
const { transpileBytes } = await import(pathToFileURL(transpilePath));
const transpiled = await transpileBytes(new Uint8Array(component), { name: 'smoke', instantiation: 'async' });
for (const [name, bytes] of rangeBytes) {
    const written = Object.entries(transpiled.files).find(([path]) => path.endsWith(name))?.[1];
    if (!written || Buffer.compare(Buffer.from(written), Buffer.from(bytes)) !== 0) {
        throw new Error(`transpile.js did not write ${name} as the component's bytes.`);
    }
}

// The bindings read JCO_DEBUG once, when they load. A host may refuse the read: Deno with a scoped --allow-env throws
// NotCapable from process.env. Such a host is not debugging, and the bindings must still load there.
{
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
