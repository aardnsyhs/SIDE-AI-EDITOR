"""Project-local, hash-verified Phase 1 environment; standard library bootstrap only.

Run with an existing Python using -I -B. Subcommands: baseline, prepare,
verify, integrity. No production scripts, probes, renders, or tests are run.
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import email.parser
import hashlib
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import time
import uuid
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out" / "forensics"
BASELINE = OUT / "integrity_baseline.json"
INTEGRITY = OUT / "integrity_report.json"
ENV = ROOT / ".venv-forensics"
PYTHON = ENV / "Scripts" / "python.exe"
GLOBAL = Path("C:/Users/Ardiansyah/AppData/Local/Python/pythoncore-3.15-64")
RUNTIME_URL = (
    "https://api.nuget.org/v3-flatcontainer/python/3.12.10/python.3.12.10.nupkg"
)
CATALOG_URL = (
    "https://api.nuget.org/v3/catalog0/data/2025.04.08.14.01.15/python.3.12.10.json"
)
RUNTIME_SHA512 = "u9pNz2iKlCEbYtUJaKkbOPMF0LjR7NkCafdKhvigpPzrt8oWKgdTpHaR6z3wyWQAm9PYGUxv0Zr66NX9AeHMDw=="
PINS = {
    "jsonschema": "4.23.0",
    "attrs": "25.1.0",
    "jsonschema-specifications": "2024.10.1",
    "referencing": "0.36.2",
    "rpds-py": "0.23.1",
    "typing-extensions": "4.12.2",
}
# Exact review scope only. Production/runtime/media paths cannot be authorized.
AUTHORIZABLE_PATHS = frozenset(
    {
        "forensics/README.md",
        "forensics/ingestion.py",
        "forensics/provenance.schema.json",
        "README.md",
        ".gitignore",
        "tests/forensics/test_ingestion.py",
        "tests/forensics/test_environment.py",
    }
)
ACCEPTED_INTEGRITY = {"VERIFIED", "VERIFIED_WITH_AUTHORIZED_CHANGES"}
COMMANDS = []
REPORT = {
    "schema_version": 1,
    "status": "UNVERIFIED",
    "phase": 1,
    "security_notice": (
        "Runtime currency (verified 2026-11-21): the current upstream CPython "
        "3.12 security release is 3.12.16 (2026-10-25) and is source-only; "
        "official Windows binary installers end at 3.12.10 (PEP 693), and the "
        "official PSF Windows AMD64 NuGet feed likewise ends at 3.12.10. The "
        "deployed SHA512-verified NuGet 3.12.10 runtime is therefore behind "
        "upstream security releases and the exposure is nonzero: the stdlib "
        "network/zip/json/subprocess surfaces this helper exercises lack the "
        "3.12.11-3.12.16 fixes. Bootstrap pip is 25.0.1 (the runtime's sole "
        "ensurepip bundle); upstream pip 26.3 exists and is independently "
        "upgradable without replacing CPython, but no upgrade is performed or "
        "authorized here. Operational network modes: prepare performs online "
        "fetches (NuGet catalog/archive, PyPI metadata, wheels) with pip "
        "itself offline; verify and reproduce are offline by construction "
        "(--no-index, verified local wheels); integrity is pure local "
        "hashing. Reachability: pip index/download-path CVEs are VERIFIED "
        "UNREACHABLE only for the exact permitted argv of this helper "
        "revision; stdlib surfaces used by prepare are POTENTIALLY REACHABLE; "
        "pip surfaces beyond the permitted argv are NOT ASSESSED."
    ),
    "scope": "Only requirements-forensics.lock, scripts/prepare_forensics_environment.py, .venv-forensics, and out/forensics environment/runtime/wheel/integrity artifacts.",
    "limitations": [
        "This is one actual install, followed by offline hash-locked resolution re-verification; not a second clean-environment install.",
        "No Phase 2 tests, existing project scripts, ffprobe invocations, or rendering were run.",
        "File path/size/mtime/SHA256 snapshots bound filesystem claims to the protected roots and snapshot times; not continuous monitoring, ACL/registry auditing, or proof of other processes' actions.",
        "ImageIO and its historical hash are deferred (metadata-only review); not downloaded or installed. No OpenCV, scikit, NumPy, or ImageIO packages are approved here.",
    ],
    "commands": COMMANDS,
}


# F2: explicit child-environment policy. Forbidden prefixes are dropped from the
# parent; Windows-required keys are retained; two operational constants are set.
# Raw user-specific values are never serialized: retained values are bound into
# the audit with SHA256 digests only, and digests do not prove that retained
# values are safe, benign, or isolated. PATH inheritance remains a residual risk.
FORBIDDEN_ENV_PREFIXES = ("python", "pip_")
REQUIRED_ENV_KEYS = (
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "TEMP",
    "TMP",
    "PATH",
    "COMSPEC",
    "PATHEXT",
)
SET_ENV_KEYS = {"PYTHONDONTWRITEBYTECODE": "1", "PIP_CONFIG_FILE": os.devnull}
REQUIRED_ENV_FOLDED = frozenset(key.casefold() for key in REQUIRED_ENV_KEYS)
REPRO_ENV = ROOT / ".venv-forensics-repro"
REPRO_STAGING = OUT / "repro-staging"
# Refinement C: the pinned runtime's ensurepip bundles exactly one bootstrap
# wheel (pip-25.0.1-py3-none-any.whl, recorded in runtime.ensurepip_bundled_wheels).
EXPECTED_BOOTSTRAP_PIP = "25.0.1"


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(
        json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    temp.replace(path)


def digest(path, algorithm="sha256"):
    with path.open("rb") as f:
        return hashlib.file_digest(f, algorithm).hexdigest()


def snapshot_file(p):
    before = p.stat()
    value = digest(p)
    after = p.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise RuntimeError(f"File changed during snapshot: {p}")
    return {"size": after.st_size, "mtime_ns": after.st_mtime_ns, "sha256": value}


def inventory(root, excluded=()):
    """Read every file, including caches; refuse links rather than omit targets."""
    if not root.is_dir():
        raise RuntimeError(f"Required protected root missing: {root}")
    files, directories, paths = {}, [], []
    for current, dirs, names in os.walk(root, followlinks=False):
        dirs.sort()
        names.sort()
        for name in dirs:
            p = Path(current) / name
            if p.is_symlink() or p.is_junction():
                raise RuntimeError(
                    f"Protected directory link needs explicit review: {p}"
                )
            directories.append(p.relative_to(root).as_posix())
        for name in names:
            p = Path(current) / name
            key = p.relative_to(root).as_posix()
            if key in excluded:
                continue
            if p.is_symlink():
                raise RuntimeError(f"Protected file link needs explicit review: {p}")
            paths.append(p)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        for p, data in zip(paths, executor.map(snapshot_file, paths)):
            files[p.relative_to(root).as_posix()] = data
    return {
        "root": str(root.resolve()),
        "excluded_files": list(excluded),
        "directories": sorted(directories),
        "files": files,
        "file_count": len(files),
        "total_bytes": sum(f["size"] for f in files.values()),
    }


def protected_specs():
    specs = [
        (ROOT / name, ["prepare_forensics_environment.py"] if name == "scripts" else [])
        for name in (
            ".venv",
            "node_modules",
            "src",
            "config",
            "scripts",
            "tests",
            "assets",
            "public",
            "forensics",
            ".agents",
        )
    ]
    specs += [(GLOBAL, []), (Path("D:/IDM/Downloads/VOD"), [])]
    tapes = Path("D:/Clip Tiktok")
    selected = sorted(
        p
        for p in tapes.iterdir()
        if p.is_file()
        and any(p.name.startswith(f"Tape #{n:03d}") for n in range(21, 26))
    )
    if len(selected) != 5:
        raise RuntimeError(
            f"Expected precisely five Tape #021-025 files, found {selected}"
        )
    return specs, selected


def baseline():
    if BASELINE.exists():
        raise RuntimeError("Refusing to replace an existing baseline")
    started = now()
    specs, tapes = protected_specs()
    trees = []
    for path, excluded in specs:
        print(f"Hashing protected tree: {path}", flush=True)
        trees.append(inventory(path, excluded))
        save(
            OUT / "integrity_baseline.progress.json",
            {
                "started_utc": started,
                "checkpoint_utc": now(),
                "trees": trees,
                "complete": False,
            },
        )
    singles = sorted(
        [
            p
            for p in ROOT.iterdir()
            if p.is_file() and p.name != "requirements-forensics.lock"
        ]
        + tapes
    )
    single_files = {}
    for p in singles:
        before = p.stat()
        sha = digest(p)
        after = p.stat()
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise RuntimeError(f"File changed during baseline: {p}")
        single_files[str(p.resolve())] = {
            "size": after.st_size,
            "mtime_ns": after.st_mtime_ns,
            "sha256": sha,
        }
    data = {
        "schema_version": 1,
        "started_utc": started,
        "completed_utc": now(),
        "method": "Streaming SHA256, full file membership, size and nanosecond mtime; includes global Python caches; no original files modified.",
        "bootstrap_python": sys.executable,
        "bootstrap_version": sys.version,
        "trees": trees,
        "single_files": single_files,
        "root_files": sorted(
            p.name
            for p in ROOT.iterdir()
            if p.is_file() and p.name != "requirements-forensics.lock"
        ),
    }
    save(BASELINE, data)
    (OUT / "integrity_baseline.progress.json").unlink(missing_ok=True)
    print(f"Baseline saved: {BASELINE}", flush=True)


def baseline_file_map(original):
    files = dict(original["single_files"])
    for tree in original["trees"]:
        files.update(
            {
                str(Path(tree["root"]) / name): value
                for name, value in tree["files"].items()
            }
        )
    return files


def load_authorized_changes(path, original, baseline_sha256):
    if path is None:
        return {}, None
    path = Path(path)
    document = json.loads(path.read_text(encoding="utf-8"))
    if (
        document.get("schema_version") != 1
        or document.get("baseline_sha256") != baseline_sha256
    ):
        raise ValueError("Authorization must bind to this exact baseline SHA256")
    if not isinstance(document.get("changes"), list):
        raise ValueError("Authorization changes must be a list")
    originals = baseline_file_map(original)
    changes = {}
    for item in document["changes"]:
        name = item.get("path")
        if name not in AUTHORIZABLE_PATHS or name in changes:
            raise ValueError(f"Unauthorized, non-exact, or duplicate path: {name!r}")
        if not isinstance(item.get("reason"), str) or not item["reason"].strip():
            raise ValueError(f"Authorization requires a reason: {name}")
        if "before" not in item or item["before"] != originals.get(str(ROOT / name)):
            raise ValueError(
                f"Authorization before snapshot differs from baseline: {name}"
            )
        after = item.get("after")
        if (
            not isinstance(after, dict)
            or set(after) != {"size", "mtime_ns", "sha256"}
            or type(after["size"]) is not int
            or after["size"] < 0
            or type(after["mtime_ns"]) is not int
            or after["mtime_ns"] < 0
            or not isinstance(after["sha256"], str)
            or not re.fullmatch(r"[0-9a-f]{64}", after["sha256"])
        ):
            raise ValueError(
                f"Authorization requires a complete after snapshot; deletions forbidden: {name}"
            )
        changes[name] = item
    return changes, {
        "path": str(path.resolve()),
        "sha256": digest(path),
        "baseline_sha256": baseline_sha256,
    }


def classify_file(path, before, after, authorizations):
    try:
        name = Path(path).relative_to(ROOT).as_posix()
    except ValueError:
        name = None
    authorization = authorizations.get(name)
    if authorization is not None and (
        authorization["before"] != before or authorization["after"] != after
    ):
        return "UNEXPECTED_CHANGE"
    if before == after:
        return "ORIGINAL_UNCHANGED"
    if authorization is not None and after is not None:
        return "AUTHORIZED_CHANGE"
    return "UNEXPECTED_CHANGE"


def integrity(authorized_changes=None):
    original = json.loads(BASELINE.read_text(encoding="utf-8"))
    result = {
        "schema_version": 1,
        "started_utc": now(),
        "baseline_sha256": digest(BASELINE),
        "status": "VERIFIED",
        "trees": [],
        "single_files": {},
        "differences": [],
        "classifications": {},
    }
    authorizations, authorization_evidence = load_authorized_changes(
        authorized_changes, original, result["baseline_sha256"]
    )
    result["authorized_changes"] = authorization_evidence
    current_files = {}
    for previous in original["trees"]:
        print(f"Rehashing protected tree: {previous['root']}", flush=True)
        current = inventory(Path(previous["root"]), previous["excluded_files"])
        result["trees"].append(current)
        current_files.update(
            {
                str(Path(current["root"]) / name): value
                for name, value in current["files"].items()
            }
        )
        if previous["directories"] != current["directories"]:
            result["differences"].append(
                {
                    "root": previous["root"],
                    "directory_membership_changed": True,
                    "classification": "UNEXPECTED_CHANGE",
                    "added": sorted(
                        set(current["directories"]) - set(previous["directories"])
                    ),
                    "removed": sorted(
                        set(previous["directories"]) - set(current["directories"])
                    ),
                }
            )
    current_root_files = sorted(
        p.name
        for p in ROOT.iterdir()
        if p.is_file() and p.name != "requirements-forensics.lock"
    )
    single_names = set(original["single_files"]) | {
        str(ROOT / name) for name in current_root_files
    }
    for name in sorted(single_names):
        p = Path(name)
        if p.is_symlink():
            raise RuntimeError(f"Protected file link needs explicit review: {p}")
        actual = snapshot_file(p) if p.is_file() else None
        result["single_files"][name] = actual
        if actual is not None:
            current_files[name] = actual
    originals = baseline_file_map(original)
    for name in sorted(originals.keys() | current_files.keys()):
        before, after = originals.get(name), current_files.get(name)
        classification = classify_file(name, before, after, authorizations)
        result["classifications"][name] = classification
        if before != after or classification == "UNEXPECTED_CHANGE":
            delta = {
                "path": name,
                "before": before,
                "after": after,
                "classification": classification,
            }
            if classification == "AUTHORIZED_CHANGE":
                delta["reason"] = authorizations[
                    Path(name).relative_to(ROOT).as_posix()
                ]["reason"]
            result["differences"].append(delta)
    # A stale entry for an absent new file must fail, even though neither inventory contains it.
    for name, authorization in authorizations.items():
        full = str(ROOT / name)
        if full not in result["classifications"]:
            result["differences"].append(
                {
                    "path": full,
                    "before": None,
                    "after": None,
                    "expected_after": authorization["after"],
                    "classification": "UNEXPECTED_CHANGE",
                }
            )
    if current_root_files != original["root_files"]:
        membership_paths = set(current_root_files) ^ set(original["root_files"])
        authorized = all(
            result["classifications"].get(str(ROOT / name)) == "AUTHORIZED_CHANGE"
            for name in membership_paths
        )
        result["differences"].append(
            {
                "root_file_membership_changed": True,
                "before": original["root_files"],
                "after": current_root_files,
                "classification": "AUTHORIZED_CHANGE"
                if authorized
                else "UNEXPECTED_CHANGE",
            }
        )
    result["classification_counts"] = {
        key: sum(v == key for v in result["classifications"].values())
        for key in ("ORIGINAL_UNCHANGED", "AUTHORIZED_CHANGE", "UNEXPECTED_CHANGE")
    }
    result["unexpected_changes"] = sum(
        d["classification"] == "UNEXPECTED_CHANGE" for d in result["differences"]
    )
    result["completed_utc"] = now()
    if result["unexpected_changes"]:
        result["status"] = "CHANGED"
    elif result["classification_counts"]["AUTHORIZED_CHANGE"]:
        result["status"] = "VERIFIED_WITH_AUTHORIZED_CHANGES"
    result["file_count"] = sum(t["file_count"] for t in result["trees"]) + len(
        result["single_files"]
    )
    result["total_bytes"] = sum(t["total_bytes"] for t in result["trees"]) + sum(
        f["size"] for f in result["single_files"].values() if f
    )
    save(INTEGRITY, result)
    print(
        f"Integrity: {result['status']}; {result['file_count']} files, {result['total_bytes']} bytes",
        flush=True,
    )
    return result


def fetch(url):
    print(f"GET {url}", flush=True)
    with urllib.request.urlopen(
        urllib.request.Request(url, headers={"User-Agent": "SIDE-forensics-phase1/1"}),
        timeout=90,
    ) as response:
        final = response.geturl()
        if not final.startswith("https://"):
            raise RuntimeError(f"Refusing non-HTTPS redirect: {final}")
        return response.read()


def fetch_json(url):
    return json.loads(fetch(url))


def child_environment(parent=None):
    """Construct a fresh, sanitized environment for a child process (F2).

    Never mutates the parent. All PYTHON* and PIP_* variables are dropped;
    Windows-required keys are retained; two constants are explicitly set.
    Windows keys are case-insensitive, so keys are indexed casefolded and a
    case collision in the supplied mapping fails closed. Returns
    (environment, audit); the audit records names and actions, the two
    public constant values, and SHA256 digests (never raw values) for
    retained variables.
    """
    source = os.environ if parent is None else parent
    index = {}
    for key, value in source.items():
        folded = key.casefold()
        if folded in index and index[folded][0] != key:
            raise RuntimeError(f"case-colliding environment keys: {key!r}")
        index[folded] = (key, value)
    child, audit, dropped, unlisted = {}, [], [], []
    for folded in sorted(index):
        key, value = index[folded]
        if folded.startswith(FORBIDDEN_ENV_PREFIXES):
            dropped.append(key)
        elif folded in REQUIRED_ENV_FOLDED:
            child[key] = value
            audit.append(
                {
                    "name": key,
                    "action": "RETAINED_REQUIRED",
                    "sha256": hashlib.sha256(value.encode("utf-8")).hexdigest(),
                }
            )
        else:
            unlisted.append(key)
    for name, value in SET_ENV_KEYS.items():
        child[name] = value
        audit.append({"name": name, "action": "SET", "value": value})
    audit.extend(
        {"name": name, "action": "DROPPED_FORBIDDEN"} for name in sorted(dropped)
    )
    audit.extend(
        {"name": name, "action": "DROPPED_UNLISTED"} for name in sorted(unlisted)
    )
    return child, {
        "policy": (
            "drop PYTHON*/PIP_*; retain Windows-required; set "
            "PYTHONDONTWRITEBYTECODE=1 and PIP_CONFIG_FILE=os.devnull; "
            "retained values are digest-bound only, not proven safe; "
            "no sandboxing or filesystem isolation is claimed"
        ),
        "variables": audit,
        "parent_forbidden_present": sorted(dropped),
        "parent_unlisted_present": sorted(unlisted),
        "checked_utc": now(),
    }


def run(command, *, child_env=None):
    """Spawn a child with a sanitized environment (F2 applies to every child)."""
    command = [str(c) for c in command]
    if child_env is None:
        child_env, audit = child_environment()
    else:
        _, audit = child_environment(child_env)
    print("COMMAND " + subprocess.list2cmdline(command), flush=True)
    completed = subprocess.run(
        command, cwd=ROOT, capture_output=True, text=True, timeout=180, env=child_env
    )
    record = {
        "argv": command,
        "returncode": completed.returncode,
        "stdout": completed.stdout,
        "stderr": completed.stderr,
        "environment_audit": audit,
    }
    COMMANDS.append(record)
    print(completed.stdout, end="", flush=True)
    if completed.stderr:
        print(completed.stderr, end="", file=sys.stderr, flush=True)
    if completed.returncode:
        raise RuntimeError(f"Command failed ({completed.returncode}): {command}")
    return completed.stdout


def preflight(executable=PYTHON, venv=True):
    code = (
        "import sys,platform,json; "
        f"assert sys.version_info[:3]==(3,12,10),sys.version; assert sys.platform=='win32'; assert platform.machine().upper()=='AMD64'; "
        f"assert (sys.prefix!=sys.base_prefix)=={venv!r}; "
        + (
            f"assert sys.prefix.casefold()=={str(ENV)!r}.casefold(); "
            f"assert sys.exec_prefix.casefold()=={str(ENV)!r}.casefold(); "
            f"assert sys.base_prefix.casefold()=={str(OUT / 'runtime' / 'python-3.12.10' / 'tools')!r}.casefold(); "
            "assert not __import__('site').ENABLE_USER_SITE; "
            if venv
            else ""
        )
        + f"assert sys.executable.casefold()=={str(executable)!r}.casefold(); "
        "print(json.dumps({'executable':sys.executable,'version':sys.version,'prefix':sys.prefix,'base_prefix':sys.base_prefix,'platform':sys.platform,'machine':platform.machine()}))"
    )
    return json.loads(run([executable, "-I", "-B", "-c", code]))


def install_arguments(dry_run=False):
    return [
        "install",
        *(["--dry-run", "--ignore-installed"] if dry_run else []),
        "--no-index",
        "--find-links",
        str(OUT / "wheels"),
        "--only-binary=:all:",
        "--require-hashes",
        *([] if dry_run else ["--no-deps"]),
        "--report",
        str(
            OUT
            / ("environment_resolution.json" if dry_run else "environment_install.json")
        ),
        "-r",
        str(ROOT / "requirements-forensics.lock"),
    ]


def verify_lock(path=None):
    entries = {}
    for line in (
        (path or ROOT / "requirements-forensics.lock")
        .read_text(encoding="utf-8")
        .splitlines()
    ):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.fullmatch(r"([a-z-]+)==([0-9.]+) --hash=sha256:([0-9a-f]{64})", line)
        if match is None or match[1] in entries:
            raise ValueError(f"Invalid or duplicate hash-locked requirement: {line!r}")
        entries[match[1]] = {"version": match[2], "sha256": match[3]}
    if {name: item["version"] for name, item in entries.items()} != PINS:
        raise ValueError(
            "Lock must contain exactly the approved six pinned dependencies"
        )
    return entries


def validate_install_arguments(args):
    if list(args) not in (install_arguments(False), install_arguments(True)):
        raise ValueError(
            "Only the exact local hash-locked install or resolution command is allowed"
        )
    for path in (
        ENV,
        PYTHON,
        OUT / "wheels",
        ROOT / "requirements-forensics.lock",
        OUT / "environment_install.json",
        OUT / "environment_resolution.json",
    ):
        if not path.resolve().is_relative_to(ROOT.resolve()):
            raise ValueError(f"Install input/output escapes project: {path}")
    verify_lock()


PIP_CONFIG_PROBE = r"""
import json,os,sys
from pathlib import Path
from pip._internal.configuration import Configuration
from pip._internal.commands import create_command
from pip._internal.locations import get_scheme
assert os.environ.get('PIP_CONFIG_FILE')==os.devnull
config=Configuration(isolated=True); config.load(); effective=dict(config.items())
assert not effective, effective
options,requirements=create_command('install',isolated=True).parse_args(sys.argv[1:])
redirects={name:getattr(options,name) for name in ('target_dir','prefix_path','root_path','use_user_site')}
assert not any(redirects.values()), redirects
scheme=get_scheme('side-forensics')
paths={name:str(getattr(scheme,name)) for name in ('purelib','platlib','headers','scripts','data')}
assert all(Path(p).resolve().is_relative_to(Path(sys.prefix).resolve()) for p in paths.values()),paths
print(json.dumps({'status':'VERIFIED','PIP_CONFIG_FILE':os.environ['PIP_CONFIG_FILE'],'effective_configuration':effective,'redirect_options':redirects,'install_scheme':paths}))
"""


def verify_pip_configuration(args=None):
    debug = pip("config", "debug")
    arguments = list(args) if args is not None else install_arguments(False)
    validate_install_arguments(arguments)
    result = json.loads(
        run([PYTHON, "-I", "-B", "-c", PIP_CONFIG_PROBE, *arguments[1:]])
    )
    result["config_debug"] = debug
    result["checked_utc"] = now()
    result["assurance"] = (
        "Applies to guarded commands from this revision onward; not retroactive proof about the initial install's configuration."
    )
    REPORT["pip_configuration"] = result
    return result


def pip(*args):
    args = [str(a) for a in args]
    if args and args[0] == "install":
        validate_install_arguments(args)
        verify_pip_configuration(args)
    elif args not in (["--version"], ["check"], ["config", "debug"]):
        raise ValueError(
            "Unsupported pip operation; configuration writes and alternate destinations are forbidden"
        )
    preflight()
    return run(
        [
            PYTHON,
            "-I",
            "-B",
            "-m",
            "pip",
            "--isolated",
            "--disable-pip-version-check",
            "--no-cache-dir",
            *args,
        ]
    )


def provision_runtime():
    runtime_dir = OUT / "runtime"
    runtime_dir.mkdir(parents=True, exist_ok=True)
    archive = runtime_dir / "python.3.12.10.nupkg"
    catalog = fetch_json(CATALOG_URL)
    save(runtime_dir / "python.3.12.10.catalog.json", catalog)
    if (
        catalog.get("authors") != "Python Software Foundation"
        or catalog.get("version") != "3.12.10"
    ):
        raise RuntimeError("Unexpected NuGet publisher/version")
    if (
        catalog.get("packageHash") != RUNTIME_SHA512
        or catalog.get("packageHashAlgorithm", "").upper() != "SHA512"
    ):
        raise RuntimeError("Published catalog does not match authorized SHA512")
    if not archive.exists():
        archive.write_bytes(fetch(RUNTIME_URL))
    actual = base64.b64encode(bytes.fromhex(digest(archive, "sha512"))).decode("ascii")
    if archive.stat().st_size != 14515433 or actual != RUNTIME_SHA512:
        raise RuntimeError(
            "Runtime archive size/SHA512 mismatch; extraction prohibited"
        )
    destination = runtime_dir / "python-3.12.10"
    if destination.exists():
        raise RuntimeError(
            "Runtime extraction directory already exists; refusing to overwrite"
        )
    with zipfile.ZipFile(archive) as z:
        names = set()
        for member in z.infolist():
            name = member.filename.replace("\\", "/")
            p = PurePosixPath(name)
            mode = member.external_attr >> 16
            key = name.casefold().rstrip("/")
            if (
                p.is_absolute()
                or ".." in p.parts
                or ":" in name
                or stat.S_ISLNK(mode)
                or member.flag_bits & 1
                or key in names
            ):
                raise RuntimeError(f"Unsafe/duplicate runtime ZIP member: {name}")
            names.add(key)
        destination.mkdir()
        z.extractall(destination)
    interpreter = destination / "tools" / "python.exe"
    info = preflight(interpreter, False)
    REPORT["runtime"] = {
        "url": RUNTIME_URL,
        "catalog_url": CATALOG_URL,
        "archive": str(archive),
        "size": archive.stat().st_size,
        "sha512_base64": actual,
        "sha256": digest(archive),
        "publisher": catalog["authors"],
        "python": info,
        "ensurepip_bundled_wheels": [
            {"path": str(p.relative_to(destination)), "sha256": digest(p)}
            for p in sorted(destination.rglob("ensurepip/_bundled/*.whl"))
        ],
    }
    if not REPORT["runtime"]["ensurepip_bundled_wheels"]:
        raise RuntimeError("Runtime lacks bundled ensurepip wheel")
    if ENV.exists():
        raise RuntimeError("Refusing to modify an existing .venv-forensics")
    run([interpreter, "-I", "-B", "-m", "venv", ENV])
    REPORT["python"] = preflight()
    REPORT["pip_bootstrap"] = {
        "method": "stdlib venv/ensurepip from SHA512-verified official PSF NuGet runtime; no pip upgrade or separate bootstrap install",
        "version_output": pip("--version").strip(),
        "runtime_archive_sha256": REPORT["runtime"]["sha256"],
    }


def download_wheels():
    wheels = OUT / "wheels"
    wheels.mkdir(parents=True, exist_ok=True)
    artifacts = []
    for name, version in PINS.items():
        metadata_url = f"https://pypi.org/pypi/{name}/{version}/json"
        metadata = fetch_json(metadata_url)
        save(wheels / f"{name}-{version}.pypi.json", metadata)
        candidates = [
            f
            for f in metadata["urls"]
            if f["packagetype"] == "bdist_wheel"
            and not f.get("yanked")
            and (
                f["filename"].endswith("-py3-none-any.whl")
                or f["filename"].endswith("-cp312-cp312-win_amd64.whl")
            )
        ]
        if len(candidates) != 1:
            raise RuntimeError(
                f"Expected one approved wheel for {name}: {[f['filename'] for f in candidates]}"
            )
        item = candidates[0]
        if not item["url"].startswith("https://files.pythonhosted.org/"):
            raise RuntimeError(f"Unexpected PyPI wheel host: {item['url']}")
        path = wheels / item["filename"]
        if not path.exists():
            path.write_bytes(fetch(item["url"]))
        sha = digest(path)
        if sha != item["digests"]["sha256"] or path.stat().st_size != item["size"]:
            raise RuntimeError(f"Published PyPI digest/size mismatch: {path}")
        with zipfile.ZipFile(path) as z:
            metadata_names = [
                n for n in z.namelist() if n.endswith(".dist-info/METADATA")
            ]
            wheel_names = [n for n in z.namelist() if n.endswith(".dist-info/WHEEL")]
            if len(metadata_names) != 1 or len(wheel_names) != 1:
                raise RuntimeError(f"Ambiguous wheel metadata: {path}")
            msg = email.parser.BytesParser().parsebytes(z.read(metadata_names[0]))
            wheel = email.parser.BytesParser().parsebytes(z.read(wheel_names[0]))
        artifacts.append(
            {
                "name": name,
                "version": version,
                "filename": path.name,
                "url": item["url"],
                "metadata_url": metadata_url,
                "sha256": sha,
                "published_sha256": item["digests"]["sha256"],
                "size": path.stat().st_size,
                "requires_python": msg.get("Requires-Python"),
                "requires_dist": msg.get_all("Requires-Dist", []),
                "tags": wheel.get_all("Tag", []),
            }
        )
    REPORT["wheels"] = artifacts
    # Validate actual wheel METADATA with pip's already-bundled packaging, before installation.
    validation = r"""
import json,sys
from pathlib import Path
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.specifiers import SpecifierSet
from pip._vendor.packaging.tags import sys_tags,parse_tag
from pip._vendor.packaging.utils import canonicalize_name
from pip._vendor.packaging.markers import default_environment
items=json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
pins={canonicalize_name(i['name']):i['version'] for i in items}
env=default_environment(); env['extra']=''
assert env['python_version']=='3.12' and env['sys_platform']=='win32' and env['platform_machine']=='AMD64',env
supported=set(sys_tags()); edges=[]
for i in items:
    assert SpecifierSet(i['requires_python'] or '').contains('3.12.10'),i
    assert any(supported.intersection(parse_tag(t)) for t in i['tags']),i
    for text in i['requires_dist']:
        r=Requirement(text); active=r.marker is None or r.marker.evaluate(env)
        edge={'package':i['name'],'requirement':text,'active':active}; edges.append(edge)
        if active:
            name=canonicalize_name(r.name)
            assert not r.url and not r.extras and name in pins,(i,text)
            assert r.specifier.contains(pins[name]),(i,text)
assert set(pins)=={'jsonschema','attrs','jsonschema-specifications','referencing','rpds-py','typing-extensions'}
print(json.dumps({'status':'VERIFIED','marker_environment':env,'dependency_edges':edges,'closure':pins}))
"""
    save(OUT / "environment_wheels.json", artifacts)
    REPORT["metadata_validation"] = json.loads(
        run([PYTHON, "-I", "-B", "-c", validation, OUT / "environment_wheels.json"])
    )
    lock = ROOT / "requirements-forensics.lock"
    if lock.exists():
        raise RuntimeError("Refusing to overwrite existing requirements-forensics.lock")
    lines = [
        "# CPython 3.12 Windows AMD64; full minimal Phase 1 closure.",
        "# Offline, binary-only install with --require-hashes --no-deps.",
        "# jsonschema is direct; all other entries are its exact active dependency closure.",
    ]
    lines.extend(
        f"{a['name']}=={a['version']} --hash=sha256:{a['sha256']}"
        for a in sorted(artifacts, key=lambda a: a["name"])
    )
    lock.write_text("\n".join(lines) + "\n", encoding="utf-8")
    REPORT["lock"] = {"path": str(lock), "sha256": digest(lock)}


VERIFY_CODE = r"""
import base64,csv,hashlib,importlib.metadata as md,io,json,sys,zipfile
from pathlib import Path
from pip._vendor.packaging.utils import canonicalize_name
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.markers import default_environment
from jsonschema import Draft202012Validator
from referencing import Registry,Resource
from referencing.jsonschema import DRAFT202012
from rpds import HashTrieMap
from attrs import define
from typing_extensions import TypeAliasType
root=Path(sys.argv[1]); items=json.loads((root/'out/forensics/environment_wheels.json').read_text(encoding='utf-8'))
expected={canonicalize_name(i['name']):i['version'] for i in items}
installed={canonicalize_name(d.metadata['Name']):d.version for d in md.distributions()}
assert {k:v for k,v in installed.items() if k!='pip'}==expected,installed
assert sys.version_info[:3]==(3,12,10) and sys.prefix!=sys.base_prefix
assert not any(Path(p).resolve().is_relative_to(root/'.venv') for p in sys.path if p)
checked=[]; record_count=0; payload_count=0; env=default_environment(); env['extra']=''
for item in items:
    dist=md.distribution(item['name']); distroot=Path(dist.locate_file('')).resolve()
    assert distroot.is_relative_to(Path(sys.prefix).resolve()),distroot
    for text in dist.requires or []:
        r=Requirement(text)
        if r.marker is None or r.marker.evaluate(env):
            assert canonicalize_name(r.name) in expected and r.specifier.contains(expected[canonicalize_name(r.name)]),text
    for entry in dist.files or []:
        if entry.hash:
            p=Path(dist.locate_file(entry)); h=hashlib.new(entry.hash.mode,p.read_bytes()).digest()
            actual=base64.urlsafe_b64encode(h).rstrip(b'=').decode()
            assert actual==entry.hash.value,('installed RECORD mismatch',str(p))
            assert entry.size is None or p.stat().st_size==entry.size
            record_count+=1
    archive=root/'out/forensics/wheels'/item['filename']
    assert hashlib.sha256(archive.read_bytes()).hexdigest()==item['sha256']
    with zipfile.ZipFile(archive) as z:
        for name in z.namelist():
            if name.endswith('/') or name.endswith('.dist-info/RECORD'):
                continue
            assert '.data/' not in name,('wheel relocation not implemented',name)
            target=distroot.joinpath(*name.split('/'))
            assert target.resolve().is_relative_to(distroot),name
            assert target.is_file(),str(target)
            assert hashlib.sha256(z.read(name)).digest()==hashlib.sha256(target.read_bytes()).digest(),('wheel payload mismatch',name)
            payload_count+=1
    checked.append({'name':item['name'],'version':dist.version,'location':str(distroot)})
# Also verify pip's installed hashed RECORD entries from the runtime ensurepip bootstrap.
pipdist=md.distribution('pip'); pip_record_count=0
for entry in pipdist.files or []:
    if entry.hash:
        p=Path(pipdist.locate_file(entry)); actual=base64.urlsafe_b64encode(hashlib.new(entry.hash.mode,p.read_bytes()).digest()).rstrip(b'=').decode()
        assert actual==entry.hash.value,str(p)
        pip_record_count+=1
schema={'$schema':'https://json-schema.org/draft/2020-12/schema','$id':'urn:side:smoke','type':'object','properties':{'value':{'type':'integer'}},'required':['value'],'additionalProperties':False}
Draft202012Validator.check_schema(schema)
registry=Registry().with_resource('urn:side:smoke',Resource.from_contents(schema,default_specification=DRAFT202012))
validator=Draft202012Validator({'$ref':'urn:side:smoke'},registry=registry)
validator.validate({'value':7}); assert list(validator.iter_errors({'value':'bad'}))
assert registry.resolver().lookup('urn:side:smoke').contents==schema
m=HashTrieMap({'a':1}); assert m.insert('b',2)['b']==2 and 'b' not in m
@define
class Example:
    value:int
assert Example(7).value==7
Alias=TypeAliasType('Alias',int); assert Alias.__value__ is int
print(json.dumps({'status':'VERIFIED','distributions':checked,'installed_versions':installed,'record_hashed_files':record_count,'wheel_payload_files':payload_count,'pip_record_hashed_files':pip_record_count,'smoke':['jsonschema draft2020-12 positive and negative validation','referencing local Registry and reference resolution','rpds HashTrieMap native extension persistence','attrs generated initializer','typing_extensions TypeAliasType'],'isolation':{'sys_path':sys.path,'user_site_enabled':__import__('site').ENABLE_USER_SITE}}))
"""


def verify_environment():
    REPORT["python"] = preflight()
    runtime = REPORT["runtime"]
    archive = Path(runtime["archive"])
    actual_sha512 = base64.b64encode(bytes.fromhex(digest(archive, "sha512"))).decode(
        "ascii"
    )
    if (
        archive.stat().st_size != 14515433
        or actual_sha512 != RUNTIME_SHA512
        or digest(archive) != runtime["sha256"]
    ):
        raise RuntimeError("Saved runtime archive no longer matches authorized hashes")
    if digest(ROOT / "requirements-forensics.lock") != REPORT["lock"]["sha256"]:
        raise RuntimeError("Requirements lock changed since installation")
    if digest(BASELINE) != REPORT["baseline"]["sha256"]:
        raise RuntimeError("Protected baseline changed since installation")
    REPORT["pip_check"] = pip("check").strip()
    REPORT["installed_verification"] = json.loads(
        run([PYTHON, "-I", "-B", "-c", VERIFY_CODE, ROOT])
    )
    REPORT["offline_resolution"] = {
        "kind": "dry-run ignoring installed packages, NOT a second clean install",
        "stdout": pip(
            "install",
            "--dry-run",
            "--ignore-installed",
            "--no-index",
            "--find-links",
            OUT / "wheels",
            "--only-binary=:all:",
            "--require-hashes",
            "--report",
            OUT / "environment_resolution.json",
            "-r",
            ROOT / "requirements-forensics.lock",
        ),
    }
    resolution = json.loads(
        (OUT / "environment_resolution.json").read_text(encoding="utf-8")
    )
    resolved = {
        i["metadata"]["name"].lower().replace("_", "-"): i["metadata"]["version"]
        for i in resolution["install"]
    }
    if resolved != PINS:
        raise RuntimeError(f"Offline closure differs: {resolved}")
    REPORT["offline_resolution"]["closure"] = resolved


def _reparse_or_link(info):
    """True for symlinks, junctions, or any Windows reparse point (F1)."""
    attributes = getattr(info, "st_file_attributes", 0)
    return bool(attributes & 0x400) or stat.S_ISLNK(info.st_mode)


def validate_bare_basename(name):
    """Reject absolute paths, separators, traversal components and drives (F1)."""
    if not isinstance(name, str) or not name or name != name.strip():
        raise ValueError(f"wheelhouse entry must be a nonblank basename: {name!r}")
    if any(ord(character) < 32 or ord(character) == 127 for character in name):
        raise ValueError(f"wheelhouse entry must not contain control characters: {name!r}")
    if "\x00" in name or "/" in name or "\\" in name:
        raise ValueError(f"wheelhouse entry must be a bare basename: {name!r}")
    pure = PurePosixPath(name)
    if (
        pure.is_absolute()
        or pure.name != name
        or len(name) > 1
        and name[1] == ":"
        or set(pure.parts) & {".", ".."}
    ):
        raise ValueError(f"wheelhouse entry must be a bare basename: {name!r}")


def validate_wheel_filename(name):
    validate_bare_basename(name)
    if not name.lower().endswith(".whl"):
        raise ValueError(f"expected a .whl wheel filename: {name!r}")


def validate_regular_file(path, root):
    """Regular file only; no symlink/junction/reparse; direct child of root."""
    info = os.lstat(path)
    if _reparse_or_link(info):
        raise ValueError(f"symlink/junction/reparse point rejected: {path}")
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"not a regular file: {path}")
    resolved = Path(path).resolve()
    if str(resolved.parent).casefold() != str(Path(root).resolve()).casefold():
        raise ValueError(f"resolved location escapes {root}: {resolved}")
    return resolved


def validate_directory_root(path, expected):
    """Directory root must exist, not be a link/reparse, and canonicalize to
    exactly the expected project-local location (refinement B)."""
    if not path.exists():
        raise ValueError(f"required directory root is missing: {path}")
    info = os.lstat(path)
    if _reparse_or_link(info):
        raise ValueError(f"directory root is a symlink/junction/reparse point: {path}")
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError(f"directory root is not a directory: {path}")
    resolved = Path(path).resolve()
    if str(resolved).casefold() != str(Path(expected).resolve()).casefold():
        raise ValueError(f"directory root resolved outside the expected location: {resolved}")
    return resolved


def plan_reproduction(lock_path=None):
    """Lock-to-sidecar correspondence; never writes or regenerates the lock."""
    lock_path = ROOT / "requirements-forensics.lock" if lock_path is None else Path(lock_path)
    if not lock_path.is_file():
        raise RuntimeError(f"existing lockfile required, none found: {lock_path}")
    lock_bytes = lock_path.read_bytes()
    entries = verify_lock(lock_path)
    index = OUT / "environment_wheels.json"
    if not index.is_file():
        raise RuntimeError(f"generation-time wheel sidecar required: {index}")
    items = json.loads(index.read_text(encoding="utf-8"))
    plan = {}
    for item in items:
        name = item["name"].lower().replace("_", "-")
        if name not in entries:
            raise ValueError(f"sidecar entry is not in the lock: {item['name']!r}")
        if item["version"] != entries[name]["version"]:
            raise ValueError(f"sidecar version differs from lock: {name}")
        if item["sha256"] != entries[name]["sha256"]:
            raise ValueError(f"sidecar SHA256 differs from lock: {name}")
        validate_wheel_filename(item["filename"])
        plan[name] = {
            "version": item["version"],
            "filename": item["filename"],
            "sha256": item["sha256"],
            "size": item.get("size"),
        }
    if set(plan) != set(entries):
        raise ValueError(
            f"lock entries missing from sidecar: {sorted(set(entries) - set(plan))}"
        )
    return lock_path, lock_bytes, plan


def inventory_wheelhouse(plan):
    """Validate the wheelhouse root and exact file set before staging (F1/B)."""
    expected_path = OUT / "wheels"
    root = validate_directory_root(expected_path, expected_path)
    expected = {item["filename"] for item in plan.values()}
    expected |= {
        f"{name}-{item['version']}.pypi.json" for name, item in plan.items()
    }
    actual = {entry.name for entry in os.scandir(root)}
    if actual != expected:
        raise ValueError(
            "wheelhouse file set mismatch; missing: "
            f"{sorted(expected - actual)}; extra: {sorted(actual - expected)}"
        )
    for name in sorted(actual):
        validate_bare_basename(name)
        validate_regular_file(root / name, root)
    return {
        "root": str(root),
        "file_count": len(actual),
        "expected_files": sorted(expected),
        "wheels": sorted(item["filename"] for item in plan.values()),
        "status": "VALIDATED",
    }


def stage_wheels(plan, root):
    """TOCTOU staging: exclusive staging dir, copy+hash, verify, revalidate.

    Staging and hash verification reduce the original wheelhouse TOCTOU
    exposure but do not provide OS-enforced protection against a same-user
    adversary modifying staged files after verification. No complete
    filesystem isolation is claimed.
    """
    REPRO_STAGING.mkdir(parents=True, exist_ok=True)
    staging = REPRO_STAGING / f"reproduce-{uuid.uuid4().hex}"
    staging.mkdir(exist_ok=False)  # Exclusive creation; collision fails closed.
    staged = []
    try:
        for name in sorted(plan):
            item = plan[name]
            source = root / item["filename"]
            validate_regular_file(source, root)
            digest = hashlib.sha256()
            size = 0
            target = staging / item["filename"]
            with source.open("rb") as reader, target.open("xb") as writer:
                while chunk := reader.read(1024 * 1024):
                    digest.update(chunk)
                    writer.write(chunk)
                    size += len(chunk)
            if digest.hexdigest() != item["sha256"]:
                raise ValueError(f"staged wheel SHA256 differs from lock: {name}")
            if item["size"] is not None and size != item["size"]:
                raise ValueError(f"staged wheel size differs from sidecar: {name}")
            staged.append(
                {
                    "name": name,
                    "version": item["version"],
                    "filename": item["filename"],
                    "sha256": digest.hexdigest(),
                    "size": size,
                }
            )
        validated_root = validate_directory_root(staging, staging)
        names = set()
        for entry in os.scandir(validated_root):
            names.add(entry.name)
            validate_regular_file(validated_root / entry.name, validated_root)
        if names != {item["filename"] for item in plan.values()}:
            raise ValueError("staged wheel set mismatch")
        return staging, staged
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


REPRO_VERIFY_CODE = r"""
import base64,hashlib,importlib.metadata as md,json,os,stat,sys,zipfile
from pathlib import Path
def canonical(name): return name.lower().replace('_','-')
def _reparse_or_link(info):
    attributes = getattr(info, 'st_file_attributes', 0)
    return bool(attributes & 0x400) or stat.S_ISLNK(info.st_mode)

staging_dir = Path(sys.argv[1])
items = json.loads(Path(sys.argv[2]).read_text(encoding='utf-8'))
pairs = []
record_count = 0
payload_checked = 0
by_name = {}
payload_mismatches = []
prefix = Path(sys.prefix).resolve()

staging_info = os.lstat(staging_dir)
if _reparse_or_link(staging_info) or not stat.S_ISDIR(staging_info.st_mode):
    raise RuntimeError(f"Staging directory is not a valid directory: {staging_dir}")

for d in md.distributions():
    name = canonical(d.metadata['Name'])
    pairs.append([name, d.version])
    by_name[name] = d

for item in items:
    filename = item['filename']
    if not isinstance(filename, str) or not filename or filename != filename.strip():
        raise ValueError(f"Invalid wheel filename: {filename!r}")
    if any(ord(c) < 32 or ord(c) == 127 for c in filename):
        raise ValueError(f"Wheel filename contains control characters: {filename!r}")
    if '\x00' in filename or '/' in filename or '\\' in filename:
        raise ValueError(f"Wheel filename must be a bare basename: {filename!r}")
    pure = Path(filename).as_posix()
    if pure != filename or set(pure.split('/')) & {'.', '..'}:
        raise ValueError(f"Wheel filename must be a bare basename: {filename!r}")

    wheel_path = staging_dir / filename
    if not wheel_path.is_relative_to(staging_dir):
        raise ValueError(f"Wheel path escapes staging directory: {wheel_path}")
    info = os.lstat(wheel_path)
    if _reparse_or_link(info):
        raise ValueError(f"Wheel is a symlink/junction/reparse point: {wheel_path}")
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"Wheel is not a regular file: {wheel_path}")

    dist = by_name.get(item['name'])
    if dist is None:
        raise RuntimeError(f"Installed distribution not found for wheel: {item['name']}")
    distroot = Path(dist.locate_file('')).resolve()
    assert distroot.is_relative_to(prefix), str(distroot)
    for entry in dist.files or []:
        if entry.hash:
            p = Path(dist.locate_file(entry))
            actual = base64.urlsafe_b64encode(hashlib.new(entry.hash.mode, p.read_bytes()).digest()).rstrip(b'=').decode()
            assert actual == entry.hash.value, ('RECORD mismatch', str(p))
            record_count += 1
    with zipfile.ZipFile(wheel_path) as z:
        for name in z.namelist():
            if name.endswith('/') or name.endswith('.dist-info/RECORD'):
                continue
            target = distroot.joinpath(*name.split('/'))
            if hashlib.sha256(z.read(name)).digest() == hashlib.sha256(target.read_bytes()).digest():
                payload_checked += 1
            else:
                payload_mismatches.append(name)
print(json.dumps({
    'distributions': pairs,
    'record_hashed_files': record_count,
    'payload_files': payload_checked,
    'payload_mismatches': payload_mismatches
}))
"""


def audit_distributions(pairs):
    """Refinement C: exact six applications plus pip 25.0.1, nothing else."""
    observed = dict(pairs)
    applications = {name: version for name, version in observed.items() if name != "pip"}
    result = {
        "applications": applications,
        "applications_exact": applications == PINS,
        "missing": sorted(set(PINS) - set(applications)),
        "version_mismatched": sorted(
            name
            for name in set(PINS) & set(applications)
            if applications[name] != PINS[name]
        ),
        "unexpected": sorted(set(applications) - set(PINS)),
        "pip_present": "pip" in observed,
        "observed_bootstrap_pip": observed.get("pip"),
        "expected_bootstrap_pip": EXPECTED_BOOTSTRAP_PIP,
        "bootstrap_pip_exact": observed.get("pip") == EXPECTED_BOOTSTRAP_PIP,
    }
    if (
        not result["applications_exact"]
        or not result["pip_present"]
        or not result["bootstrap_pip_exact"]
    ):
        raise RuntimeError(f"reproduction distribution invariant failed: {result}")
    return result


def reproduce():
    """Offline reproduction into a fresh venv; the lockfile is consumed only."""
    if REPRO_ENV.exists():
        raise RuntimeError(
            f"Refusing to modify an existing reproduction environment: {REPRO_ENV}"
        )
    lock_path, lock_bytes, plan = plan_reproduction()
    report = {
        "schema_version": 1,
        "started_utc": now(),
        "lock": {
            "path": str(lock_path),
            "sha256": hashlib.sha256(lock_bytes).hexdigest(),
            "regenerated": False,
        },
        "plan": {
            name: {key: item[key] for key in ("version", "filename", "sha256")}
            for name, item in sorted(plan.items())
        },
        "limitations": [
            "Staging and hash verification reduce the original wheelhouse TOCTOU "
            "exposure but are not OS-enforced protection against a same-user "
            "adversary modifying staged files after verification; no complete "
            "filesystem isolation is claimed.",
            "The reproduction re-verifies the pinned runtime archive hash and "
            "reuses the prepare-time extraction; extraction-time member checks "
            "belong to prepare.",
        ],
    }
    staging = None
    try:
        report["wheelhouse"] = inventory_wheelhouse(plan)
        archive = OUT / "runtime" / "python.3.12.10.nupkg"
        if not archive.is_file():
            raise RuntimeError(f"pinned runtime archive not found: {archive}")
        actual_sha512 = base64.b64encode(
            bytes.fromhex(digest(archive, "sha512"))
        ).decode("ascii")
        if archive.stat().st_size != 14515433 or actual_sha512 != RUNTIME_SHA512:
            raise RuntimeError("Runtime archive no longer matches authorized SHA512")
        interpreter = OUT / "runtime" / "python-3.12.10" / "tools" / "python.exe"
        if not interpreter.is_file():
            raise RuntimeError(f"extracted runtime interpreter not found: {interpreter}")
        report["runtime"] = {
            "archive": str(archive),
            "size": archive.stat().st_size,
            "sha512_base64": actual_sha512,
            "interpreter": str(interpreter),
            "extraction": "reused from prepare; not re-extracted here",
        }
        staging, staged = stage_wheels(plan, Path(report["wheelhouse"]["root"]))
        report["staging"] = {
            "directory": str(staging),
            "wheels": staged,
            "revalidated": True,
            "exclusive_creation": True,
        }
        run([interpreter, "-I", "-B", "-m", "venv", REPRO_ENV])
        repro_python = REPRO_ENV / "Scripts" / "python.exe"
        repro_code = (
            "import sys,platform,json; "
            f"assert sys.version_info[:3]==(3,12,10),sys.version; assert sys.platform=='win32'; "
            "assert platform.machine().upper()=='AMD64'; assert sys.prefix!=sys.base_prefix; "
            f"assert sys.prefix.casefold()=={str(REPRO_ENV)!r}.casefold(); "
            f"assert sys.exec_prefix.casefold()=={str(REPRO_ENV)!r}.casefold(); "
            f"assert sys.base_prefix.casefold()=={str(OUT / 'runtime' / 'python-3.12.10' / 'tools')!r}.casefold(); "
            "assert not __import__('site').ENABLE_USER_SITE; "
            "print(json.dumps({'executable':sys.executable,'version':sys.version,'prefix':sys.prefix}))"
        )
        report["python"] = json.loads(
            run([repro_python, "-I", "-B", "-c", repro_code])
        )
        install_report = OUT / "environment_reproduction_install.json"
        report["install"] = {
            "argv": [
                str(repro_python),
                "-I",
                "-B",
                "-m",
                "pip",
                "--isolated",
                "--disable-pip-version-check",
                "--no-cache-dir",
                "install",
                "--no-index",
                "--find-links",
                str(staging),
                "--only-binary=:all:",
                "--require-hashes",
                "--no-deps",
                "--report",
                str(install_report),
                "-r",
                str(lock_path),
            ],
            "network": "offline-only; --no-index with a verified staging directory",
        }
        run(report["install"]["argv"])
        report["install"]["pip_report"] = str(install_report)
        save(OUT / "environment_reproduction_wheels.json", staged)
        observed = json.loads(
            run([repro_python, "-I", "-B", "-c", REPRO_VERIFY_CODE, staging, OUT / "environment_reproduction_wheels.json"])
        )
        if observed["payload_mismatches"]:
            raise RuntimeError(
                f"installed bytes differ from staged wheels: {observed['payload_mismatches']}"
            )
        report["verification"] = {
            "record_hashed_files": observed["record_hashed_files"],
            "payload_files": observed["payload_files"],
            "payload_mismatches": observed["payload_mismatches"],
            "status": "VERIFIED",
        }
        report["distribution_audit"] = audit_distributions(observed["distributions"])
        if lock_path.read_bytes() != lock_bytes:
            raise RuntimeError("Lockfile changed during reproduction")
        report["lock"]["byte_identity_verified"] = True
        report["completed_utc"] = now()
        report["status"] = "VERIFIED"
    except BaseException as exc:
        report["status"] = "BLOCKED"
        report["error"] = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=False)
        save(OUT / "environment_reproduction.json", report)
    return report


def write_reports():
    REPORT["authorization_policy"] = {
        "allowed_paths": sorted(AUTHORIZABLE_PATHS),
        "accepted_integrity_statuses": sorted(ACCEPTED_INTEGRITY),
        "baseline_sha256": REPORT.get("baseline", {}).get("sha256"),
        "matching": "Exact before/after size, mtime_ns and SHA256; before=null only for new files",
        "deletions_or_directory_changes_allowed": False,
    }
    REPORT["scope"] = (
        "Phase 1 environment artifacts and tests/forensics/test_environment.py only; parent-owned code/docs/.gitignore are not edited by this helper."
    )
    REPORT["historical_install_assurance"] = {
        "config_redirection_absence": "UNVERIFIED",
        "explanation": "The initial install used --isolated but did not explicitly disable global/site pip config. Its installed bytes were verified and all protected snapshots then matched; neither observation proves that no config redirected other writes. No second actual install was performed.",
    }
    REPORT["baseline_timing"] = (
        "The immutable baseline was captured after the initial forensics implementation/setup script existed, before runtime/venv/package installation. Unchanged claims are bounded by those snapshot times, not time zero or an unknown earlier production/code version."
    )
    REPORT["limitations"] = [
        "One actual dependency install; subsequent offline dry-runs are resolution re-verification, not a second clean install.",
        "Only Phase 1 environment unit tests may have run here; no Phase 2/ingestion tests, existing production scripts, probes, or rendering were run by this helper.",
        REPORT["baseline_timing"],
        REPORT["historical_install_assurance"]["explanation"],
        "Snapshots cover file paths, size, nanosecond mtime and SHA256, not continuous monitoring, ACLs, registry state, or writes outside protected paths.",
        "ImageIO historical-hash metadata review remains deferred; no OpenCV, scikit, NumPy or ImageIO installation.",
    ]
    tests_report = OUT / "environment_tests.json"
    if tests_report.exists():
        REPORT["phase1_environment_tests"] = json.loads(
            tests_report.read_text(encoding="utf-8")
        )
    REPORT["updated_utc"] = now()
    save(OUT / "environment_report.json", REPORT)
    lines = [
        "# Phase 1 isolated environment report",
        "",
        f"Status: **{REPORT['status']}**",
        "",
        REPORT["security_notice"],
        "",
        f"Environment Python: `{PYTHON}`",
        "",
        "## Results",
        "",
    ]
    for key in (
        "runtime",
        "pip_bootstrap",
        "metadata_validation",
        "lock",
        "pip_configuration",
        "pip_check",
        "environment_validation",
        "installed_verification",
        "offline_resolution",
        "integrity",
    ):
        value = REPORT.get(key)
        if value is None:
            lines.append(f"- {key}: UNVERIFIED")
        else:
            detail = (
                value.get("status", "recorded; see JSON")
                if isinstance(value, dict)
                else value
            )
            lines.append(f"- {key}: {detail}")
    if REPORT.get("runtime"):
        runtime = REPORT["runtime"]
        lines += [
            "",
            "## Runtime and bootstrap",
            "",
            f"- Official publisher: {runtime['publisher']}.",
            f"- Archive: `{Path(runtime['archive']).name}` ({runtime['size']:,} bytes).",
            f"- Published SHA512 (base64, verified before extraction): `{runtime['sha512_base64']}`.",
            f"- Runtime archive SHA256: `{runtime['sha256']}`.",
            f"- Bundled bootstrap: {REPORT.get('pip_bootstrap', {}).get('version_output', 'UNVERIFIED')}.",
            "- The project-local runtime was used without running a global Python installer, activation, PATH edit or registry operation. Absence of initial pip-config redirection is UNVERIFIED; see historical assurance below.",
            "- Every helper-spawned child now receives an explicitly constructed sanitized environment (V1.2.4): all PYTHON*/PIP_* variables dropped, Windows-required keys retained, `PYTHONDONTWRITEBYTECODE=1` and `PIP_CONFIG_FILE=os.devnull` set. The command log records names, actions and SHA256 digests only — never raw user-specific values; digests bind observed values but do not prove safety or sandboxing, and PATH inheritance remains a residual risk.",
        ]
    if REPORT.get("wheels"):
        lines += [
            "",
            "## Exact installed closure",
            "",
            "| Package | Version | Wheel | SHA256 |",
            "| --- | --- | --- | --- |",
        ]
        for item in sorted(REPORT["wheels"], key=lambda i: i["name"]):
            lines.append(
                f"| {item['name']} | {item['version']} | `{item['filename']}` | `{item['sha256']}` |"
            )
        lines += [
            "",
            "All five pure-Python wheels use `py3-none-any`; rpds-py uses `cp312-cp312-win_amd64`. Actual wheel Requires-Python and every Requires-Dist marker were checked on Windows CPython 3.12.10 before installation. Installation used the local wheel archive only, `--only-binary=:all: --require-hashes --no-deps`; no implicit dependencies.",
        ]
    if REPORT.get("installed_verification"):
        installed = REPORT["installed_verification"]
        lines += [
            "",
            "## Installed-byte and functional verification",
            "",
            f"- Hashed installed dependency RECORD entries: {installed['record_hashed_files']}.",
            f"- Wheel payload files compared byte-for-byte by SHA256: {installed['wheel_payload_files']}.",
            f"- Hashed bundled-pip RECORD entries: {installed['pip_record_hashed_files']}.",
        ]
        lines += [f"- PASS: {name}." for name in installed["smoke"]]
    if REPORT.get("integrity"):
        integrity_result = REPORT["integrity"]
        lines += [
            "",
            "## Protected-file snapshot result",
            "",
            f"- Status: {integrity_result['status']}; {integrity_result.get('file_count', 0):,} files / {integrity_result.get('total_bytes', 0):,} bytes.",
            f"- Full deltas retained: {len(integrity_result.get('differences', []))}; unexpected changes: {integrity_result.get('unexpected_changes', 'UNVERIFIED')}.",
            f"- File classifications: `{json.dumps(integrity_result.get('classification_counts', {}), sort_keys=True)}`.",
            "- Full global Python tree was included, without cache exclusions. Existing project .venv, production node_modules, source/config/scripts/tests/assets/public/forensics/.agents, original root files, all three source VOD/WAV files, and five Tapes #021-025 were included.",
            "- Only the new setup script and lock are excluded from protected original-file membership; the baseline is never reset.",
        ]
    if REPORT.get("error"):
        lines += ["", "## Blocker", "", REPORT["error"]]
    lines += ["", "## Boundaries and deferred work", ""] + [
        f"- {s}" for s in REPORT["limitations"]
    ]
    lines += [
        "",
        "## Artifacts",
        "",
        "- `integrity_baseline.json`: full protected before snapshot.",
        "- `integrity_report.json`: full after snapshot and exact differences.",
        "- `environment_wheels.json`, `wheels/*.pypi.json`: wheel metadata, URLs, hashes, requirements and tags.",
        "- `environment_resolution.json`: pip offline hash-locked dry-run result.",
        "- `runtime/`: official PSF archive, catalog, extracted local runtime.",
        "- `environment_report.json`: interpreter identity, pip bootstrap, full commands/stdout/stderr, validation.",
        "",
        "## Recheck commands (from project root)",
        "",
        "```sh",
        f'"{PYTHON.as_posix()}" -I -B scripts/prepare_forensics_environment.py verify',
        f'"{PYTHON.as_posix()}" -I -B scripts/prepare_forensics_environment.py integrity',
        "```",
        "",
        "Add `--authorized-changes out/forensics/authorized_changes.json` to either command after the parent freezes reviewed files. Without it, changed/new protected files remain unexpected and exit nonzero. Authorized matches yield VERIFIED_WITH_AUTHORIZED_CHANGES; all full deltas remain in the integrity report. No baseline reset or original-file repair is performed.",
        "",
        "## Exact reviewed-change authorization format",
        "",
        "Parent creates the JSON only after review/freeze: schema_version=1; baseline_sha256 is SHA256 of the unchanged integrity_baseline.json; changes is a list of {path, reason, before, after}. Paths must be exact project-relative names from the list below. before is the complete baseline {size, mtime_ns, sha256} object, or null only for a file absent from the baseline. after must be the complete current {size, mtime_ns, sha256} object. Null after/deletions, wildcards, duplicate paths, incorrect baseline hashes, stale after snapshots, and all other paths are rejected.",
        "",
        *[f"- `{name}`" for name in sorted(AUTHORIZABLE_PATHS)],
        "",
        "Obtain before snapshots with baseline_file_map(json.loads(BASELINE.read_text())) and after snapshots with snapshot_file(ROOT / path), using this stdlib helper. Never regenerate the baseline. The parent must review every entry and reason before using the resulting allowlist.",
        "",
        "Example schema (SHA256 values and integer snapshot fields must be the actual frozen values, not these descriptive labels):",
        "",
        "```json",
        '{"schema_version": 1, "baseline_sha256": "SHA256 of unchanged integrity_baseline.json", "changes": [{"path": "tests/forensics/test_environment.py", "reason": "Reviewed Phase 1 isolation and integrity verifier tests", "before": null, "after": {"size": 0, "mtime_ns": 0, "sha256": "actual frozen file SHA256"}}]}',
        "```",
        "",
        "Include every reviewed delta, not just the illustrative new-file entry. Existing files require their full baseline before object. The runtime helper rejects the descriptive placeholders above; no authorization file is created automatically.",
        "",
        "Production .venv/node_modules/src/config/assets/public, global Python, VOD/reference media and directory removals/additions cannot be allowlisted.",
        "",
    ]
    (OUT / "environment_report.md").write_text("\n".join(lines), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action",
        choices=("baseline", "prepare", "verify", "integrity", "reproduce"),
    )
    parser.add_argument(
        "--authorized-changes",
        type=Path,
        help="Reviewed exact-path before/after snapshots bound to the immutable baseline",
    )
    args = parser.parse_args()
    action = args.action
    if args.authorized_changes is not None and action not in ("verify", "integrity"):
        parser.error("--authorized-changes is only supported for verify/integrity")
    if sys.platform != "win32":
        raise RuntimeError("Windows-only authorized setup; no platform fallback")
    if action == "reproduce":
        reproduce()
        return
    if action == "baseline":
        baseline()
        return
    if action in ("verify", "integrity"):
        previous = json.loads(
            (OUT / "environment_report.json").read_text(encoding="utf-8")
        )
        REPORT.update(previous)
        COMMANDS.extend(previous.get("commands", []))
        REPORT["commands"] = COMMANDS
    try:
        REPORT.pop("error", None)
        if not BASELINE.exists():
            raise RuntimeError("Capture baseline before environment provisioning")
        if action == "prepare":
            REPORT["started_utc"] = now()
            REPORT["baseline"] = {"path": str(BASELINE), "sha256": digest(BASELINE)}
            REPORT["bootstrap"] = {
                "executable": sys.executable,
                "version": sys.version,
                "role": "stdlib-only orchestration/download/baseline; never used for pip",
            }
            REPORT["ffprobe_on_path_not_executed"] = shutil.which("ffprobe")
            provision_runtime()
            download_wheels()
            pip(*install_arguments(False))
        if digest(BASELINE) != REPORT["baseline"]["sha256"]:
            raise RuntimeError("Protected baseline changed since installation")
        if action != "integrity":
            REPORT["environment_validation"] = {"status": "UNVERIFIED"}
            verify_environment()
            REPORT["environment_validation"] = {
                "status": "VERIFIED",
                "checked_utc": now(),
                "kind": "Config-disabled checks and offline resolution; no actual reinstall",
            }
        result = integrity(args.authorized_changes)
        REPORT["integrity"] = {
            k: v
            for k, v in result.items()
            if k not in ("trees", "single_files", "classifications")
        }
        REPORT["status"] = (
            result["status"]
            if result["status"] in ACCEPTED_INTEGRITY
            and REPORT.get("environment_validation", {}).get("status") == "VERIFIED"
            else "UNVERIFIED"
        )
        if result["status"] not in ACCEPTED_INTEGRITY:
            REPORT["error"] = (
                "Unexpected protected-file changes remain. Parent must review/freeze exact snapshots and supply --authorized-changes; baseline was not reset."
            )
    except Exception as exc:
        REPORT["status"] = "BLOCKED"
        REPORT["error"] = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        write_reports()
    if REPORT["status"] not in ACCEPTED_INTEGRITY:
        raise SystemExit(2)


if __name__ == "__main__":
    main()
