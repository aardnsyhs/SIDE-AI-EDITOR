"""Phase 1 environment checks only: no network, package installs or Phase 2 tests.

Run: .venv-forensics/Scripts/python.exe -I -B tests/forensics/test_environment.py -v
"""

import base64
import copy
import email.parser
import hashlib
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "forensics_environment_setup", ROOT / "scripts" / "prepare_forensics_environment.py"
)
environment = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(environment)
EXPECTED_PINS = {
    "jsonschema": "4.23.0",
    "attrs": "25.1.0",
    "jsonschema-specifications": "2024.10.1",
    "referencing": "0.36.2",
    "rpds-py": "0.23.1",
    "typing-extensions": "4.12.2",
}


class PipIsolationTests(unittest.TestCase):
    def test_every_read_only_pip_child_disables_config_without_mutating_parent(self):
        result = subprocess.CompletedProcess([], 0, stdout="ok\n", stderr="")
        for arguments in (("--version",), ("check",), ("config", "debug")):
            with (
                self.subTest(arguments=arguments),
                mock.patch.dict(
                    os.environ,
                    {
                        "PIP_CONFIG_FILE": "untrusted-pip.ini",
                        "PIP_TARGET": "untrusted-target",
                    },
                ),
                mock.patch.object(environment, "preflight") as preflight,
                mock.patch.object(
                    environment.subprocess, "run", return_value=result
                ) as child,
            ):
                self.assertEqual(environment.pip(*arguments), "ok\n")
                preflight.assert_called_once_with()
                argv = child.call_args.args[0]
                child_env = child.call_args.kwargs["env"]
                self.assertIsNot(child_env, os.environ)
                self.assertEqual(child_env["PIP_CONFIG_FILE"], os.devnull)
                self.assertEqual(os.environ["PIP_CONFIG_FILE"], "untrusted-pip.ini")
                self.assertEqual(argv[0], str(environment.PYTHON))
                self.assertIn("-I", argv)
                self.assertIn("--isolated", argv)
                self.assertIn("--no-cache-dir", argv)

    def test_install_and_dry_run_require_guard_and_explicit_child_environment(self):
        for dry_run in (False, True):
            arguments = environment.install_arguments(dry_run)
            with (
                self.subTest(dry_run=dry_run),
                mock.patch.object(
                    environment, "validate_install_arguments"
                ) as validate,
                mock.patch.object(environment, "verify_pip_configuration") as config,
                mock.patch.object(environment, "preflight") as identity,
                mock.patch.object(environment.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="", stderr="")) as child,
            ):
                environment.pip(*arguments)
                validate.assert_called_once_with(arguments)
                config.assert_called_once_with(arguments)
                identity.assert_called_once_with()
                # Check that run was called with env containing PIP_CONFIG_FILE
                call_env = child.call_args.kwargs.get("env", {})
                self.assertEqual(call_env.get("PIP_CONFIG_FILE"), os.devnull)

    def test_redirects_and_configuration_writes_never_start_subprocess(self):
        cases = [
            ("config", "set", "global.target", "elsewhere"),
            ("uninstall", "jsonschema"),
        ]
        cases += [
            tuple(environment.install_arguments() + [flag, "elsewhere"])
            for flag in ("--target", "--prefix", "--root", "--report")
        ]
        cases += [tuple(environment.install_arguments() + ["--user"])]
        for arguments in cases:
            with (
                self.subTest(arguments=arguments),
                mock.patch.object(environment, "run") as child,
            ):
                with self.assertRaises(ValueError):
                    environment.pip(*arguments)
                child.assert_not_called()

    def test_identity_failure_prevents_pip(self):
        with (
            mock.patch.object(
                environment, "preflight", side_effect=RuntimeError("wrong prefix")
            ),
            mock.patch.object(environment, "run") as child,
        ):
            with self.assertRaisesRegex(RuntimeError, "wrong prefix"):
                environment.pip("check")
            child.assert_not_called()


class LocalArtifactTests(unittest.TestCase):
    def test_exact_six_hashed_pins(self):
        self.assertEqual(environment.PINS, EXPECTED_PINS)
        entries = environment.verify_lock()
        self.assertEqual(
            {name: item["version"] for name, item in entries.items()}, EXPECTED_PINS
        )
        for item in entries.values():
            self.assertRegex(item["sha256"], r"^[0-9a-f]{64}$")

    def test_lock_rejects_missing_duplicate_unhashed_or_extra_options(self):
        valid = "\n".join(
            f"{name}=={version} --hash=sha256:{'a' * 64}"
            for name, version in EXPECTED_PINS.items()
        )
        invalid = [
            "\n".join(valid.splitlines()[1:]),
            valid + "\n" + valid.splitlines()[0],
            valid.replace(" --hash=sha256:" + "a" * 64, "", 1),
            valid + "\n--target elsewhere",
        ]
        for text in invalid:
            with (
                self.subTest(text=text),
                mock.patch.object(Path, "read_text", return_value=text),
            ):
                with self.assertRaises(ValueError):
                    environment.verify_lock()

    def test_saved_wheels_match_lock_and_published_metadata_when_present(self):
        index = environment.OUT / "environment_wheels.json"
        if not index.exists():
            self.skipTest("Local wheel metadata not provisioned")
        items = json.loads(index.read_text(encoding="utf-8"))
        self.assertEqual({i["name"]: i["version"] for i in items}, EXPECTED_PINS)
        lock = environment.verify_lock()
        for item in items:
            with self.subTest(package=item["name"]):
                wheel = environment.OUT / "wheels" / item["filename"]
                self.assertTrue(wheel.is_file())
                sha = environment.digest(wheel)
                self.assertEqual(sha, item["published_sha256"])
                self.assertEqual(sha, item["sha256"])
                self.assertEqual(sha, lock[item["name"]]["sha256"])
                self.assertEqual(wheel.stat().st_size, item["size"])
                published = json.loads(
                    (
                        wheel.parent / f"{item['name']}-{item['version']}.pypi.json"
                    ).read_text(encoding="utf-8")
                )
                release = next(
                    f for f in published["urls"] if f["filename"] == item["filename"]
                )
                self.assertEqual(release["digests"]["sha256"], sha)
                self.assertEqual(release["url"], item["url"])
                with zipfile.ZipFile(wheel) as archive:
                    metadata = email.parser.BytesParser().parsebytes(
                        archive.read(
                            next(
                                n
                                for n in archive.namelist()
                                if n.endswith(".dist-info/METADATA")
                            )
                        )
                    )
                    self.assertEqual(
                        metadata["Name"].lower().replace("_", "-"), item["name"]
                    )
                    self.assertEqual(metadata["Version"], item["version"])
                    self.assertEqual(
                        metadata.get("Requires-Python"), item["requires_python"]
                    )
                    self.assertEqual(
                        metadata.get_all("Requires-Dist", []), item["requires_dist"]
                    )
                suffix = (
                    "-cp312-cp312-win_amd64.whl"
                    if item["name"] == "rpds-py"
                    else "-py3-none-any.whl"
                )
                self.assertTrue(wheel.name.endswith(suffix))

    def test_saved_runtime_published_sha512_and_recorded_sha256_when_present(self):
        archive = environment.OUT / "runtime" / "python.3.12.10.nupkg"
        if not archive.exists():
            self.skipTest("Local runtime archive not provisioned")
        actual = base64.b64encode(
            bytes.fromhex(environment.digest(archive, "sha512"))
        ).decode("ascii")
        self.assertEqual(actual, environment.RUNTIME_SHA512)
        self.assertEqual(archive.stat().st_size, 14515433)
        self.assertEqual(
            environment.digest(archive),
            "0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8",
        )
        catalog = json.loads(
            (archive.parent / "python.3.12.10.catalog.json").read_text(encoding="utf-8")
        )
        self.assertEqual(catalog["authors"], "Python Software Foundation")
        self.assertEqual(catalog["packageHash"], actual)


class AuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.before = {"size": 1, "mtime_ns": 1, "sha256": "1" * 64}
        self.after = {"size": 2, "mtime_ns": 2, "sha256": "2" * 64}
        self.original = {
            "single_files": {str(ROOT / "README.md"): self.before},
            "trees": [],
        }
        self.document = {
            "schema_version": 1,
            "baseline_sha256": "b" * 64,
            "changes": [
                {
                    "path": "README.md",
                    "reason": "Reviewed parent documentation update",
                    "before": self.before,
                    "after": self.after,
                }
            ],
        }

    def load(self, document):
        with (
            mock.patch.object(Path, "read_text", return_value=json.dumps(document)),
            mock.patch.object(environment, "digest", return_value="c" * 64),
        ):
            return environment.load_authorized_changes(
                environment.OUT / "authorized_changes.json", self.original, "b" * 64
            )[0]

    def test_exact_reviewed_snapshots_and_new_file_null_before_are_supported(self):
        self.document["changes"].append(
            {
                "path": "tests/forensics/test_environment.py",
                "reason": "Phase 1 tests",
                "before": None,
                "after": self.after,
            }
        )
        self.assertEqual(len(self.load(self.document)), 2)

    def test_production_paths_wildcards_and_traversal_cannot_be_authorized(self):
        for path in (
            ".venv/file",
            "node_modules/file",
            "src/a.ts",
            "config/a.json",
            "assets/a",
            "public/a",
            str(environment.GLOBAL / "python.exe"),
            "D:/IDM/Downloads/VOD/a.webm",
            "D:/Clip Tiktok/Tape #021.mp4",
            "forensics/*",
            "../README.md",
            "./README.md",
        ):
            document = copy.deepcopy(self.document)
            document["changes"][0]["path"] = path
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.load(document)

    def test_wrong_baseline_before_deletion_duplicate_and_missing_reason_fail(self):
        variants = []
        for key, value in (("before", None), ("after", None), ("reason", "")):
            document = copy.deepcopy(self.document)
            document["changes"][0][key] = value
            variants.append(document)
        document = copy.deepcopy(self.document)
        document["baseline_sha256"] = "d" * 64
        variants.append(document)
        document = copy.deepcopy(self.document)
        document["changes"].append(copy.deepcopy(document["changes"][0]))
        variants.append(document)
        for document in variants:
            with self.subTest(document=document), self.assertRaises(ValueError):
                self.load(document)

    def test_classifies_original_authorized_stale_and_deleted(self):
        changes = self.load(self.document)
        path = ROOT / "README.md"
        self.assertEqual(
            environment.classify_file(path, self.before, self.before, {}),
            "ORIGINAL_UNCHANGED",
        )
        self.assertEqual(
            environment.classify_file(path, self.before, self.after, changes),
            "AUTHORIZED_CHANGE",
        )
        self.assertEqual(
            environment.classify_file(path, self.before, self.before, changes),
            "UNEXPECTED_CHANGE",
        )
        self.assertEqual(
            environment.classify_file(path, self.before, None, changes),
            "UNEXPECTED_CHANGE",
        )

    def test_integrity_authorized_status_full_deltas_and_immutable_baseline(self):
        # Scratch files stay inside the owned environment, never the real protected trees.
        if not environment.ENV.is_dir():
            self.skipTest("Owned scratch environment not provisioned")
        with tempfile.TemporaryDirectory(
            prefix="environment-unit-", dir=environment.ENV
        ) as scratch:
            root = Path(scratch)
            (root / "tests" / "forensics").mkdir(parents=True)
            readme = root / "README.md"
            readme.write_text("before", encoding="utf-8")
            before = environment.snapshot_file(readme)
            baseline = root / "baseline.json"
            original = {
                "single_files": {str(readme): before},
                "root_files": ["README.md"],
                "trees": [
                    {
                        "root": str(root / "tests"),
                        "files": {},
                        "directories": ["forensics"],
                        "excluded_files": [],
                    }
                ],
            }
            environment.save(baseline, original)
            baseline_bytes = baseline.read_bytes()
            readme.write_text("reviewed after", encoding="utf-8")
            testfile = root / "tests" / "forensics" / "test_environment.py"
            testfile.write_text("# scratch", encoding="utf-8")
            config = root / "authorization.json"
            environment.save(
                config,
                {
                    "schema_version": 1,
                    "baseline_sha256": environment.digest(baseline),
                    "changes": [
                        {
                            "path": "README.md",
                            "reason": "reviewed",
                            "before": before,
                            "after": environment.snapshot_file(readme),
                        },
                        {
                            "path": "tests/forensics/test_environment.py",
                            "reason": "reviewed test",
                            "before": None,
                            "after": environment.snapshot_file(testfile),
                        },
                    ],
                },
            )
            # Baseline/config/report are owned artifacts, outside the synthetic project root-file inventory.
            with (
                mock.patch.object(environment, "ROOT", root),
                mock.patch.object(environment, "BASELINE", baseline),
                mock.patch.object(environment, "INTEGRITY", root / "report.json"),
                mock.patch.object(
                    Path, "iterdir", autospec=True, return_value=iter([readme])
                ),
            ):
                result = environment.integrity(config)
            self.assertEqual(result["status"], "VERIFIED_WITH_AUTHORIZED_CHANGES")
            self.assertEqual(result["unexpected_changes"], 0)
            self.assertEqual(len(result["differences"]), 2)
            self.assertEqual(result["classification_counts"]["AUTHORIZED_CHANGE"], 2)
            self.assertEqual(baseline.read_bytes(), baseline_bytes)
            with (
                mock.patch.object(environment, "ROOT", root),
                mock.patch.object(environment, "BASELINE", baseline),
                mock.patch.object(environment, "INTEGRITY", root / "report.json"),
                mock.patch.object(
                    Path, "iterdir", autospec=True, return_value=iter([readme])
                ),
            ):
                result = environment.integrity()
            self.assertEqual(result["status"], "CHANGED")
            self.assertEqual(result["unexpected_changes"], 2)


class ChildEnvironmentTests(unittest.TestCase):
    """F2: sanitized child environment and privacy-preserving audit."""

    FORBIDDEN = (
        "PYTHONPATH",
        "PYTHONHOME",
        "PYTHONPYCACHEPREFIX",
        "PYTHONUSERBASE",
        "PYTHONSTARTUP",
        "PYTHONEXECUTABLE",
        "PIP_INDEX_URL",
        "PIP_TARGET",
    )

    def poisoned_parent(self):
        parent = dict(os.environ)
        for name in self.FORBIDDEN:
            parent[name] = "untrusted-value"
        return parent

    def test_forbidden_variables_dropped_and_constants_set(self):
        env, audit = environment.child_environment(self.poisoned_parent())
        for name in self.FORBIDDEN:
            self.assertNotIn(name, env)
        self.assertEqual(env["PYTHONDONTWRITEBYTECODE"], "1")
        self.assertEqual(env["PIP_CONFIG_FILE"], os.devnull)
        actions = {entry["action"] for entry in audit["variables"]}
        self.assertIn("DROPPED_FORBIDDEN", actions)
        self.assertIn("RETAINED_REQUIRED", actions)
        self.assertIn("SET", actions)
        dropped = {
            entry["name"]
            for entry in audit["variables"]
            if entry["action"] == "DROPPED_FORBIDDEN"
        }
        self.assertTrue(set(self.FORBIDDEN) <= dropped | {"PIP_CONFIG_FILE"})

    def test_required_windows_variables_are_retained(self):
        parent = {name: f"value-{name}" for name in environment.REQUIRED_ENV_KEYS}
        env, audit = environment.child_environment(parent)
        for name in environment.REQUIRED_ENV_KEYS:
            self.assertEqual(env[name], f"value-{name}")
        self.assertEqual(audit["parent_forbidden_present"], [])
        self.assertEqual(audit["parent_unlisted_present"], [])

    def test_parent_environment_is_never_mutated(self):
        before = dict(os.environ)
        env, _ = environment.child_environment()
        self.assertIsNot(env, os.environ)
        self.assertEqual(dict(os.environ), before)

    def test_case_insensitive_keys_and_collision_fails_closed(self):
        env, _ = environment.child_environment({"SystemRoot": "C:/Windows"})
        self.assertIn("SystemRoot", env)
        with self.assertRaisesRegex(RuntimeError, "case-colliding"):
            environment.child_environment({"Path": "a", "PATH": "b"})

    def test_audit_never_serializes_raw_user_values(self):
        parent = {
            "PYTHONPATH": "SECRET-PYTHONPATH-TOKEN",
            "PATH": "SECRET-PATH-TOKEN",
            "TEMP": "SECRET-TEMP-TOKEN",
            "TMP": "SECRET-TMP-TOKEN",
        }
        env, audit = environment.child_environment(parent)
        blob = json.dumps(audit)  # Only check audit, not env (env contains actual values)
        for token in (
            "SECRET-PYTHONPATH-TOKEN",
            "SECRET-PATH-TOKEN",
            "SECRET-TEMP-TOKEN",
            "SECRET-TMP-TOKEN",
        ):
            self.assertNotIn(token, blob)
        self.assertIn("PYTHONPATH", json.dumps(audit))  # Name recorded, value never.
        retained = {
            entry["name"]: entry
            for entry in audit["variables"]
            if entry["action"] == "RETAINED_REQUIRED"
        }
        self.assertEqual(
            retained["PATH"]["sha256"],
            hashlib.sha256(b"SECRET-PATH-TOKEN").hexdigest(),
        )
        constants = {
            entry["name"]: entry
            for entry in audit["variables"]
            if entry["action"] == "SET"
        }
        self.assertEqual(constants["PIP_CONFIG_FILE"]["value"], os.devnull)
        self.assertEqual(constants["PYTHONDONTWRITEBYTECODE"]["value"], "1")

    def test_run_applies_sanitized_environment_to_every_child(self):
        result = subprocess.CompletedProcess([], 0, stdout="ok", stderr="")
        with (
            mock.patch.dict(os.environ, {"PYTHONPATH": "evil-token"}),
            mock.patch.object(environment.subprocess, "run", return_value=result) as child,
            mock.patch.object(environment, "COMMANDS", []),
        ):
            environment.run(["anything", "--flag"])
            env = child.call_args.kwargs["env"]
            self.assertNotIn("PYTHONPATH", env)
            self.assertEqual(env["PIP_CONFIG_FILE"], os.devnull)
            self.assertEqual(env["PYTHONDONTWRITEBYTECODE"], "1")
            audit = environment.COMMANDS[-1]["environment_audit"]
            self.assertNotIn("evil-token", json.dumps(audit))
            self.assertIn("PYTHONPATH", json.dumps(audit))

    def test_digest_semantics_documented_not_safety_claims(self):
        _, audit = environment.child_environment()
        self.assertIn("not proven safe", audit["policy"])
        self.assertIn("no sandboxing", audit["policy"])


class ReproductionValidationTests(unittest.TestCase):
    """F1: filename grammar, root/object validation, staging, accounting."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="repro-unit-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.out = self.root / "out" / "forensics"
        self.wheels = self.out / "wheels"
        self.wheels.mkdir(parents=True)

    def lock_text(self):
        return "\n".join(
            f"{name}=={version} --hash=sha256:{hashlib.sha256(name.encode()).hexdigest()}"
            for name, version in sorted(EXPECTED_PINS.items())
        ) + "\n"

    def write_sidecar(self, overrides=()):
        items = []
        for name, version in sorted(EXPECTED_PINS.items()):
            item = {
                "name": name,
                "version": version,
                "filename": f"{name.replace('-', '_') if name == 'rpds-py' else name}-{version}"
                + ("-cp312-cp312-win_amd64.whl" if name == "rpds-py" else "-py3-none-any.whl"),
                "sha256": hashlib.sha256(name.encode()).hexdigest(),
                "size": len(name.encode()),
            }
            for target, key, value in overrides:
                if target == name and key in item:
                    item[key] = value
            items.append(item)
            # Write wheel file with content that matches the expected SHA256
            (self.wheels / item["filename"]).write_bytes(name.encode())
        (self.out / "environment_wheels.json").write_text(json.dumps(items))
        for name, version in sorted(EXPECTED_PINS.items()):
            (self.wheels / f"{name}-{version}.pypi.json").write_text("{}")
        lock = self.root / "requirements-forensics.lock"
        lock.write_text(self.lock_text(), encoding="utf-8")
        return lock

    def plan(self):
        with mock.patch.object(environment, "OUT", self.out):
            return environment.plan_reproduction(self.root / "requirements-forensics.lock")

    def test_filename_grammar_rejects_traversal_absolute_and_control(self):
        for name in (
            "../x.whl",
            "a/b.whl",
            "a\\b.whl",
            "C:/x.whl",
            "/x.whl",
            "..",
            ".",
            "x.json",
            "a\x08b.whl",
            "",
            "  x.whl",
        ):
            with self.subTest(name=name), self.assertRaises(ValueError):
                environment.validate_wheel_filename(name)
        environment.validate_wheel_filename("rpds_py-0.23.1-cp312-cp312-win_amd64.whl")

    def test_regular_file_validation_rejects_objects_and_escape(self):
        victim = self.wheels / "x.whl"
        victim.write_bytes(b"wheel")
        environment.validate_regular_file(victim, self.wheels)  # Accepts regular.
        directory = self.wheels / "d.whl"
        directory.mkdir()
        with self.assertRaises(ValueError):
            environment.validate_regular_file(directory, self.wheels)
        outside = self.root / "elsewhere.whl"
        outside.write_bytes(b"wheel")
        with self.assertRaisesRegex(ValueError, "escapes"):
            environment.validate_regular_file(outside, self.wheels)
        link = self.wheels / "link.whl"
        try:
            os.symlink(victim, link)
        except (OSError, NotImplementedError):
            self.skipTest("symlink creation not permitted on this host")
        with self.assertRaisesRegex(ValueError, "reparse"):
            environment.validate_regular_file(link, self.wheels)

    def test_root_validation_rejects_missing_and_mislocated(self):
        with self.assertRaisesRegex(ValueError, "missing"):
            environment.validate_directory_root(self.root / "absent", self.root / "absent")
        (self.root / "real").mkdir()
        with self.assertRaisesRegex(ValueError, "expected location"):
            environment.validate_directory_root(self.root / "real", self.root / "other")

    def test_plan_rejects_sidecar_hash_version_and_set_mismatch(self):
        self.write_sidecar(overrides=(("jsonschema", "sha256", "f" * 64),))
        with self.assertRaisesRegex(ValueError, "SHA256 differs from lock"):
            self.plan()
        self.write_sidecar(overrides=(("jsonschema", "version", "9.9.9"),))
        with self.assertRaisesRegex(ValueError, "version differs"):
            self.plan()
        self.write_sidecar()
        extra = json.loads((self.out / "environment_wheels.json").read_text())
        extra.append(
            {"name": "surprise", "version": "1", "filename": "s.whl", "sha256": "0" * 64}
        )
        (self.out / "environment_wheels.json").write_text(json.dumps(extra))
        (self.wheels / "s.whl").write_bytes(b"0")
        with self.assertRaisesRegex(ValueError, "not in the lock"):
            self.plan()

    def test_inventory_rejects_missing_extra_and_validates_exact_set(self):
        self.write_sidecar()
        with mock.patch.object(environment, "OUT", self.out):
            report = environment.inventory_wheelhouse(self.plan()[2])
            self.assertEqual(report["status"], "VALIDATED")
        extra = self.wheels / "extra.whl"
        extra.write_bytes(b"extra")
        with (
            mock.patch.object(environment, "OUT", self.out),
            self.assertRaisesRegex(ValueError, "extra"),
        ):
            environment.inventory_wheelhouse(self.plan()[2])
        extra.unlink()
        companion = self.wheels / "jsonschema-4.23.0.pypi.json"
        saved = companion.read_text()
        companion.unlink()
        with (
            mock.patch.object(environment, "OUT", self.out),
            self.assertRaisesRegex(ValueError, "missing"),
        ):
            environment.inventory_wheelhouse(self.plan()[2])
        companion.write_text(saved)

    def test_staging_copies_hashes_revalidates_and_mismatch_cleans_up(self):
        self.write_sidecar()
        with mock.patch.object(environment, "OUT", self.out):
            plan = self.plan()[2]
            staging, staged = environment.stage_wheels(plan, self.wheels)
            try:
                self.assertEqual(
                    sorted(item["name"] for item in staged), sorted(plan)
                )
                for item in staged:
                    source = self.wheels / item["filename"]
                    self.assertEqual(
                        (staging / item["filename"]).read_bytes(),
                        source.read_bytes(),
                    )
            finally:
                environment.shutil.rmtree(staging)
            # A wheel whose bytes no longer match the lock must fail and clean up.
            victim = plan["jsonschema"]
            (self.wheels / victim["filename"]).write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "staged wheel SHA256"):
                environment.stage_wheels(plan, self.wheels)
            self.assertEqual(
                [p.name for p in environment.REPRO_STAGING.iterdir()], []
            )

    def test_distribution_audit_enforces_exact_six_and_pip_25_0_1(self):
        good = [(name, version) for name, version in EXPECTED_PINS.items()]
        good.append(("pip", environment.EXPECTED_BOOTSTRAP_PIP))
        result = environment.audit_distributions(good)
        self.assertEqual(result["observed_bootstrap_pip"], "25.0.1")
        self.assertTrue(result["applications_exact"])
        for pairs, pattern in (
            (good[:-1], "pip"),
            ([(n, v) for n, v in good if n != "pip"] + [("pip", "25.1")], "invariant"),
            (good + [("leftovers", "1")], "invariant"),
            ([(n, "9.9.9" if n == "jsonschema" else v) for n, v in good], "invariant"),
        ):
            with self.subTest(pairs=pairs), self.assertRaisesRegex(
                RuntimeError, pattern
            ):
                environment.audit_distributions(pairs)

    def test_install_arguments_remain_offline_only(self):
        arguments = environment.install_arguments()
        self.assertIn("--no-index", arguments)
        self.assertEqual(
            arguments[arguments.index("--find-links") + 1], str(environment.OUT / "wheels")
        )
        self.assertIn("--require-hashes", arguments)
        self.assertIn("--no-deps", arguments)
        self.assertIn("--only-binary=:all:", arguments)
        environment.validate_install_arguments(list(arguments))
        with self.assertRaises(ValueError):
            environment.validate_install_arguments(
                list(arguments) + ["--index-url", "https://evil.example"]
            )

    def test_pip_argv_allowlist_and_prepare_guard_regression(self):
        for arguments in (("wheel", "x"), ("download", "x"), ("debug",)):
            with self.subTest(arguments=arguments), self.assertRaises(ValueError):
                environment.pip(*arguments)
        with self.assertRaises(ValueError):
            environment.validate_install_arguments(["install", "--user"])

    def test_reproduce_path_makes_no_network_calls(self):
        self.write_sidecar()
        with (
            mock.patch.object(environment, "OUT", self.out),
            mock.patch.object(
                environment, "fetch", side_effect=AssertionError("network forbidden")
            ),
            mock.patch.object(
                environment.urllib.request,
                "urlopen",
                side_effect=AssertionError("network forbidden"),
            ),
        ):
            lock_path, lock_bytes, plan = environment.plan_reproduction(
                self.root / "requirements-forensics.lock"
            )
            environment.inventory_wheelhouse(plan)
            environment.fetch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
