"""Focused checks for the patched Jco bindgen build and release recipe."""

import importlib.util
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


BUILD = load("build_jco_bindgen", ROOT / "eng/build-jco-bindgen.py")
PACKAGE = load(
    "package_jco_bindgen_release", ROOT / "eng/package-jco-bindgen-release.py")


class JcoBindgenBuildTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="jco-bindgen-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def test_source_tree_digest_ignores_creation_order_and_metadata(self):
        first = self.root / "first"
        second = self.root / "second"
        for root, names in (
            (first, ("Cargo.toml", "crates/a.rs", "packages/b.ts")),
            (second, ("packages/b.ts", "crates/a.rs", "Cargo.toml")),
        ):
            for index, name in enumerate(names):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(name, encoding="utf-8")
                path.touch()
        self.assertEqual(BUILD.source_tree_sha256(first),
                         BUILD.source_tree_sha256(second))

    def test_path_audit_rejects_home_and_build_roots(self):
        BUILD.assert_path_free(b"/_/jco/src/lib.rs\0/_/cargo/src/lib.rs", [])
        with self.assertRaisesRegex(ValueError, "home-directory"):
            BUILD.assert_path_free(b"/home/builder/.cargo/src/lib.rs", [])
        build_root = self.root / "source"
        with self.assertRaisesRegex(ValueError, "build-directory"):
            BUILD.assert_path_free(str(build_root).encode(), [build_root])

    def test_outputs_include_every_module_the_bindings_load(self):
        bindings = b"""getCoreModule('a.core.wasm'); getCoreModule("a.core2.wasm")"""
        BUILD.assert_loads_only_outputs({"a.js": bindings, "a.core.wasm": b"", "a.core2.wasm": b""})
        with self.assertRaisesRegex(ValueError, "leave out modules they load: a.core2.wasm"):
            BUILD.assert_loads_only_outputs({"a.js": bindings, "a.core.wasm": b""})
        with self.assertRaisesRegex(ValueError, "load no core module"):
            BUILD.assert_loads_only_outputs({"a.js": b"", "a.core.wasm": b""})

    def test_pins_bind_source_patch_license_and_remapping(self):
        config = BUILD.pins()
        self.assertEqual("/_/jco", config["build"]["pathRemapping"]["source"])
        self.assertEqual("/_/cargo",
                         config["build"]["pathRemapping"]["cargoHome"])
        self.assertEqual(config["patch"]["sha256"],
                         BUILD.sha256(ROOT / config["patch"]["path"]))
        self.assertEqual(config["license"]["sha256"],
                         BUILD.sha256(ROOT / config["license"]["path"]))

    def test_pins_ship_the_module_with_its_bindings(self):
        config = BUILD.pins()
        self.assertEqual(
            ["js-component-bindgen-component.core.wasm",
             "js-component-bindgen-component.core2.wasm",
             "js-component-bindgen-component.core3.wasm",
             "js-component-bindgen-component.core4.wasm",
             "js-component-bindgen-component-instantiation.js"],
            [entry["name"] for entry in config["outputs"]])

    def test_pins_reject_an_output_outside_the_source_tree(self):
        config = json.loads(BUILD.PINS_PATH.read_text(encoding="utf-8"))
        config["outputs"][1]["path"] = "../escape.js"
        pins_path = self.root / "jco-bindgen.json"
        pins_path.write_text(json.dumps(config), encoding="utf-8")
        original = BUILD.PINS_PATH
        BUILD.PINS_PATH = pins_path
        self.addCleanup(setattr, BUILD, "PINS_PATH", original)
        with self.assertRaisesRegex(ValueError, "outputs"):
            BUILD.pins()


def outputs_for(config, module):
    return {
        entry["name"]: module if entry["name"] == PACKAGE.MODULE_NAME
        else f"// {entry['name']}\n".encode()
        for entry in config["outputs"]
    }


class JcoBindgenPackageTests(unittest.TestCase):
    def receipt(self, config, outputs, source_commit):
        return {
            "schemaVersion": 2,
            "sourceCommit": source_commit,
            "jcoCommit": config["upstream"]["revision"],
            "effectiveVersion": config["effectiveVersion"],
            "sourceArchiveSha256": config["upstream"]["sourceArchiveSha256"],
            "sourceTreeSha256": config["upstream"]["sourceTreeSha256"],
            "patchSha256": config["patch"]["sha256"],
            "outputs": {
                name: {"sha256": PACKAGE.sha256(contents), "size": len(contents)}
                for name, contents in sorted(outputs.items())
            },
            "testCommands": config["build"]["testCommands"],
            "command": config["build"]["command"],
            "pathRemapping": config["build"]["pathRemapping"],
            "smokeFixture": config["smokeTest"]["fixture"],
            "rustcVersion": "rustc 1.98.1 (48a229cea 2026-09-01)",
            "cargoVersion": "cargo 1.98.1 (797e8a9bc 2026-08-05)",
            "nodeVersion": "v26.7.0",
            "pnpmVersion": "11.28.11",
        }

    def test_archive_round_trips_exact_inventory_and_receipt(self):
        config = PACKAGE.pins()
        source_commit = "a" * 40
        outputs = outputs_for(config, b"\0asm" + b"x" * 1_000_000)
        receipt = self.receipt(config, outputs, source_commit)
        patch = (ROOT / config["patch"]["path"]).read_bytes()
        license_text = (ROOT / config["license"]["path"]).read_bytes()

        archive = PACKAGE.archive_bytes(outputs, receipt, patch, license_text, config)

        self.assertEqual(
            receipt, PACKAGE.verify_archive(archive, config, source_commit))
        with zipfile.ZipFile(io.BytesIO(archive)) as opened:
            self.assertEqual(
                [entry["name"] for entry in config["outputs"]] +
                ["build-receipt.json", "jco-netwasm.patch", "LICENSE.upstream"],
                opened.namelist())

    def test_release_identity_accepts_the_pinned_netwasm_revision(self):
        config = PACKAGE.pins()
        self.assertRegex(config["releaseTag"], r"-netwasm\.[0-9]+\Z")

    def test_receipt_rejects_a_different_module(self):
        config = PACKAGE.pins()
        source_commit = "b" * 40
        outputs = outputs_for(config, b"\0asm" + b"x" * 1_000_000)
        receipt = self.receipt(config, outputs, source_commit)
        changed = dict(outputs)
        changed[PACKAGE.MODULE_NAME] = changed[PACKAGE.MODULE_NAME][:-1] + b"y"

        with self.assertRaisesRegex(ValueError, "receipt"):
            PACKAGE.validate_receipt(receipt, changed, config, source_commit)

    def test_receipt_rejects_a_different_or_missing_binding(self):
        config = PACKAGE.pins()
        source_commit = "d" * 40
        outputs = outputs_for(config, b"\0asm" + b"x" * 1_000_000)
        receipt = self.receipt(config, outputs, source_commit)
        changed = dict(outputs)
        changed["js-component-bindgen-component-instantiation.js"] += b"// changed\n"
        missing = dict(outputs)
        del missing["js-component-bindgen-component-instantiation.js"]

        for candidate in (changed, missing):
            with self.assertRaisesRegex(ValueError, "receipt"):
                PACKAGE.validate_receipt(receipt, candidate, config, source_commit)

    def test_receipt_rejects_unpinned_or_pathful_tool_versions(self):
        config = PACKAGE.pins()
        source_commit = "c" * 40
        outputs = outputs_for(config, b"\0asm" + b"x" * 1_000_000)
        receipt = self.receipt(config, outputs, source_commit)
        receipt["rustcVersion"] = "rustc 0.0.0 /Users/builder/toolchain"

        with self.assertRaisesRegex(ValueError, "tool version"):
            PACKAGE.validate_receipt(receipt, outputs, config, source_commit)


if __name__ == "__main__":
    unittest.main()
