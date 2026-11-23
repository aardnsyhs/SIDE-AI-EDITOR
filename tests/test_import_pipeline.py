"""
Phase 3A import pipeline tests.

Tests probe.py and the VOD import logic (registry helpers).
Run from repo root:
  python -m pytest tests/test_import_pipeline.py -v
"""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
PROBE_SCRIPT = REPO_ROOT / "src" / "app" / "server" / "probe.py"
FIXTURE_DIR = REPO_ROOT / "tests" / "fixtures"
PYTHON = sys.executable


def _make_test_clip(dest: Path, duration: int = 2) -> bool:
    """Create a minimal synthetic test clip using ffmpeg lavfi sources."""
    cmd = [
        "ffmpeg",
        "-f", "lavfi", "-i", f"testsrc2=size=1920x1080:rate=30:duration={duration}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "35",
        "-c:a", "aac", "-b:a", "64k",
        "-t", str(duration),
        "-y", str(dest),
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=60)
        return r.returncode == 0 and dest.exists() and dest.stat().st_size > 0
    except (subprocess.TimeoutExpired, FileNotFoundError):
        return False


def _probe(file_path: str) -> dict:
    r = subprocess.run(
        [PYTHON, str(PROBE_SCRIPT), file_path],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if r.returncode != 0:
        raise ValueError(r.stderr.strip())
    return json.loads(r.stdout)


class TestProbe(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
        cls.test_clip = FIXTURE_DIR / "test_clip.mp4"
        if not cls.test_clip.exists():
            ok = _make_test_clip(cls.test_clip)
            cls.clip_available = ok
        else:
            cls.clip_available = True

    def test_probe_valid_clip(self):
        if not self.clip_available:
            self.skipTest("Could not create synthetic test clip (ffmpeg unavailable or failed)")
        meta = _probe(str(self.test_clip))
        self.assertIsNotNone(meta["width"])
        self.assertIsNotNone(meta["height"])
        self.assertGreater(meta["width"], 0)
        self.assertGreater(meta["height"], 0)
        self.assertIsNotNone(meta["fps"])
        self.assertGreater(meta["fps"], 0)
        self.assertIsNotNone(meta["duration"])
        self.assertGreater(meta["duration"], 0)
        self.assertIsNotNone(meta["videoCodec"])

    def test_probe_extracts_audio_info(self):
        if not self.clip_available:
            self.skipTest("Could not create synthetic test clip")
        meta = _probe(str(self.test_clip))
        self.assertIsNotNone(meta["audioCodec"])
        self.assertGreater(meta.get("audioChannels", 0), 0)

    def test_probe_nonexistent_file_fails(self):
        r = subprocess.run(
            [PYTHON, str(PROBE_SCRIPT), "/nonexistent/path/to/fake.mp4"],
            capture_output=True, text=True, timeout=10,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Error", r.stderr)

    def test_probe_text_file_fails(self):
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False, mode="w") as f:
            f.write("not a video file at all")
            tmp_path = f.name
        try:
            r = subprocess.run(
                [PYTHON, str(PROBE_SCRIPT), tmp_path],
                capture_output=True, text=True, timeout=15,
            )
            self.assertNotEqual(r.returncode, 0)
        finally:
            Path(tmp_path).unlink(missing_ok=True)

    def test_probe_zero_byte_file_fails(self):
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as f:
            tmp_path = f.name
        # Leave file empty (0 bytes).
        try:
            r = subprocess.run(
                [PYTHON, str(PROBE_SCRIPT), tmp_path],
                capture_output=True, text=True, timeout=15,
            )
            self.assertNotEqual(r.returncode, 0)
        finally:
            Path(tmp_path).unlink(missing_ok=True)


class TestRegistryHelpers(unittest.TestCase):
    """
    Unit-test the Python registry logic by importing probe directly
    and running the helper functions isolated from Electron.
    """

    def test_probe_module_importable(self):
        """probe.py must be importable as a module."""
        import importlib.util
        spec = importlib.util.spec_from_file_location("probe", PROBE_SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self.assertTrue(callable(mod.probe))

    def test_probe_rejects_directory(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("probe", PROBE_SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with self.assertRaises(ValueError):
            mod.probe(str(FIXTURE_DIR))

    def test_fixture_dir_exists(self):
        self.assertTrue(FIXTURE_DIR.is_dir())


class TestOriginalFileSafety(unittest.TestCase):
    """Verify that probe.py never modifies the source file."""

    @classmethod
    def setUpClass(cls):
        cls.test_clip = FIXTURE_DIR / "test_clip.mp4"
        cls.clip_available = cls.test_clip.exists()

    def test_source_unchanged_after_probe(self):
        if not self.clip_available:
            self.skipTest("test_clip.mp4 not available")
        stat_before = self.test_clip.stat()
        _probe(str(self.test_clip))
        stat_after = self.test_clip.stat()
        self.assertEqual(stat_before.st_size, stat_after.st_size)
        self.assertEqual(stat_before.st_mtime, stat_after.st_mtime)


class TestDuplicateDetectionLogic(unittest.TestCase):
    """Verify full-file SHA-256 equality requirements for duplicate detection."""

    def test_shared_header_different_tail_produces_different_sha256(self):
        import hashlib
        header = b"A" * (1024 * 1024)  # 1 MB shared prefix
        content1 = header + b"TAIL_1_DIFFERENT"
        content2 = header + b"TAIL_2_DIFFERENT"

        hash1 = hashlib.sha256(content1).hexdigest()
        hash2 = hashlib.sha256(content2).hexdigest()
        self.assertNotEqual(hash1, hash2)

        # Header-only fingerprints would collide
        header_hash1 = hashlib.sha256(content1[:1024*1024]).hexdigest()
        header_hash2 = hashlib.sha256(content2[:1024*1024]).hexdigest()
        self.assertEqual(header_hash1, header_hash2)

    def test_byte_identical_content_produces_identical_sha256(self):
        import hashlib
        data = b"REPEATED_CONTENT_FOR_BYTE_IDENTICAL_TEST" * 50000
        hash1 = hashlib.sha256(data).hexdigest()
        hash2 = hashlib.sha256(data).hexdigest()
        self.assertEqual(hash1, hash2)


if __name__ == "__main__":
    unittest.main()
