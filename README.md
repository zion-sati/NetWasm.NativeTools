# NetWasm NativeTools

Pinned native build recipes and release assets for tools used to build NetWasm applications. The repository builds `wasm-ld` for Windows ARM64, NetWasm's patched Jco bindgen, and a multithreaded browser build of Binaryen's `wasm-opt` on GitHub Actions. Built tools belong in versioned GitHub Releases, not Git.

This repository and its `wasm-ld` release assets use LLVM's [Apache-2.0 license with LLVM Exceptions](LICENSE.txt). Each release archive includes the pinned upstream LLVM and LLD licenses, bundled third-party notices, and a build receipt.

## Windows ARM64 wasm-ld

[`eng/toolchain.json`](eng/toolchain.json) is the one place to update the LLVM revision, selected source-tree digest, build flags, notice digests, and next release tag. The [release workflow](.github/workflows/release.yml) runs only when started manually from `main`. It builds on a native Windows ARM64 runner, verifies the PE machine type and version, packages the executable with its path-free build receipt and pinned notices, checks the uploaded archive, then publishes the GitHub Release. A failed build never publishes a release; a failed upload check leaves a draft for inspection.

The release contains `wasm-ld-<LLVM version>-win-arm64.<build>.zip` and `SHA256SUMS`. Consumers must pin the exact tag, asset name, and archive SHA-256. Do not use `latest` or replace an existing asset. A new LLVM source, build recipe, or Windows toolchain qualification gets a new build revision and release tag.

The receipt records the LLVM commit and selected source-tree digest, the actual downloaded source archive hash, compiler/CMake/Ninja/Windows SDK versions, build flags, builder commit, and executable hash. Separate builds have produced different executable hashes from the same source and toolchain versions, so this repository does not claim byte-for-byte reproducibility. The published release asset is the immutable input for NetWasm's host-tools package.

## Patched Jco bindgen

The patch changes the Component Model runtime that Jco puts into the bindings it
generates, and one part of its bindgen:

- A suspended guest resumes as soon as an event becomes pending, a subtask
  resolves or backpressure is released, rather than when a 10 ms timer next
  polls.
- A host read or write of a stream or future settles as soon as its event is
  pending, not on a timer or a macrotask later: a guest resumed on the next
  macrotask may compute without waiting again, and what it wrote is then out.
- What finished streams and futures held is released: they leave their maps once
  both ends are dropped, and the ends that the host holds leave the component's
  tables when the host is done with them.
- Bytes that a host stream supplies reach the guest as `Uint8Array`s copied in
  bulk rather than one at a time.
- An asynchronous import's results are lowered once, when the call returns, so a
  returned resource, string or list no longer leaves a second copy behind.
- What a host answers to a call that the guest has canceled is dropped. This is the
  fix for [GHSA-c4p3-6q4h-f4xq](https://github.com/bytecodealliance/jco/security/advisories/GHSA-c4p3-6q4h-f4xq),
  which is on Jco's main branch and not in Jco 1.44.0.

A release ships the bindgen component as jco-transpile loads it: the bindgen
module, which embeds the runtime, the small core modules beside it and the
generated JavaScript bindings that instantiate them. They come from one build and
work only together, since the compiler decides the order of the modules' imports.

[`eng/jco-bindgen.json`](eng/jco-bindgen.json) pins the upstream Jco revision and
source tree, NetWasm patch, license, Rust, Node, pnpm, canonical source paths,
the files a release ships and the next release identity. The
[`release-jco-bindgen`](.github/workflows/release-jco-bindgen.yml) workflow runs
only when started manually from `main`. It builds on GitHub's Linux runner,
remaps the checkout and Cargo registry roots before Rust records panic
locations, rejects user-home and build-directory paths in every file it ships,
and exercises those exact files through jco-transpile's API: a declared error is
told from an error that looks like it, bindings load without reading the
environment, a core module of 256 MiB transpiles, a stream read completes with
the values already supplied, and a yielded guest resumes without a clamped timer.
It packages the files with a path-free build receipt, the patch and the upstream
license.

The release contains `jco-bindgen-<Jco version>-netwasm.<build>.zip` and
`SHA256SUMS`. Consumers pin the tag, asset name, archive hash, each file's hash
and the builder commit. A changed source, patch, recipe, or toolchain gets a new
immutable build revision.

## Multithreaded browser wasm-opt

[`eng/browser-wasm-opt.json`](eng/browser-wasm-opt.json) pins Binaryen,
Emscripten, CMake, Ninja, the upstream license, the browser adaptation, and the
release identity. The
[`release-browser-wasm-opt`](.github/workflows/release-browser-wasm-opt.yml)
workflow compiles Binaryen's actual `wasm-opt` CLI to an ES module and Wasm
module with pthread support. It verifies shared memory, rejects local build
paths, and exercises the output in a cross-origin-isolated Chromium page with
real pthread workers before packaging it.

The host selects the worker count at runtime from
`navigator.hardwareConcurrency`, capped at eight and reserving two processors
for the tools worker and page. It passes the same count to Emscripten's
preallocated pthread pool and Binaryen's `BINARYEN_CORES`, which avoids
synchronous thread-creation deadlocks while scaling down on smaller devices.

The release contains `binaryen-wasm-opt-<Binaryen version>-browser.<build>.zip`
and `SHA256SUMS`. The archive contains `wasm-opt.js`, `wasm-opt.wasm`, the
upstream license, and a path-free build receipt. Consumers pin the exact tag,
archive hash, JavaScript hash, Wasm hash, and builder commit.
