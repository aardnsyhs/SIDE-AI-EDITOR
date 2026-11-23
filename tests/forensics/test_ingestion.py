"""Synthetic-only Phase 2 tests. No real subprocess, media, or network access."""

import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from forensics import ingestion as ing

FIXTURES = Path(__file__).with_name("fixtures")
HAS_SCHEMA = (
    importlib.util.find_spec("jsonschema") is not None
    and importlib.util.find_spec("referencing") is not None
)


UNKNOWN_MAPPING_HASHES = {
    endpoint + "_asset_sha256": None
    for endpoint in ("source", "extracted", "render_input", "output")
}


def reseal(record):
    record["record_sha256"] = ing.canonical_record_sha256(record)
    return record


class ProbeFixture(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="side-forensics-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.media = self.root / "media ; not-a-command.mp4"
        self.media.write_bytes((FIXTURES / "synthetic.bin").read_bytes())
        self.tool = self.root / "ffprobe placeholder.bin"
        self.tool.write_bytes(b"synthetic executable identity; never executed\n")
        self.stdout = (FIXTURES / "probe_video_audio.json").read_bytes()
        self.which = patch.object(
            ing.shutil, "which", return_value=str(self.tool)
        ).start()
        self.run = patch.object(
            ing.subprocess, "run", side_effect=self.fake_run
        ).start()
        self.addCleanup(patch.stopall)

    def fake_run(self, command, **kwargs):
        self.assertIs(kwargs["shell"], False)
        self.assertIs(kwargs["capture_output"], True)
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        self.assertGreater(kwargs["timeout"], 0)
        self.assertNotIn("text", kwargs)
        self.assertEqual(command[0], str(self.tool.resolve()))
        if command[1:] == ["-version"]:
            stdout = b"ffprobe version synthetic-1\r\nbuild config synthetic\r\n"
        else:
            self.assertEqual(command[1:-1], list(ing.PROBE_FLAGS))
            self.assertEqual(
                command[command.index("-format_whitelist") + 1], "mov,matroska,webm,wav"
            )
            self.assertEqual(command[command.index("-protocol_whitelist") + 1], "file")
            self.assertEqual(command[-1], str(self.media.resolve()))
            self.assertNotIn("-count_frames", command)
            self.assertNotIn("-count_packets", command)
            self.assertNotIn("-show_frames", command)
            stdout = self.stdout
        return subprocess.CompletedProcess(command, 0, stdout, b"")

    def ingest(self, **kwargs):
        return ing.ingest_media(self.media, ffprobe=self.tool, **kwargs)


class ProbeTests(ProbeFixture):
    def test_full_sha256_known_bytes_and_streaming(self):
        self.media.write_bytes(b"abc")
        known = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        self.assertEqual(
            ing.sha256_file(self.media, expected_sha256=known.upper()), known
        )
        data = bytes(range(256)) * 10000 + b"final bytes must be hashed"
        self.media.write_bytes(data)
        self.assertEqual(ing.sha256_file(self.media), hashlib.sha256(data).hexdigest())
        self.run.assert_not_called()

    def test_stat_and_fstat_ctime_are_compared_within_each_api(self):
        info = self.media.stat()
        fields = {
            name: getattr(info, name)
            for name in (
                "st_dev",
                "st_ino",
                "st_size",
                "st_mtime_ns",
                "st_ctime_ns",
                "st_mode",
            )
        }
        descriptor = SimpleNamespace(
            **{**fields, "st_ctime_ns": info.st_ctime_ns + 100}
        )
        with patch.object(ing.os, "fstat", return_value=descriptor):
            self.assertEqual(
                ing.sha256_file(self.media),
                hashlib.sha256(self.media.read_bytes()).hexdigest(),
            )
        changed = SimpleNamespace(**{**fields, "st_ctime_ns": info.st_ctime_ns + 101})
        with patch.object(ing.os, "fstat", side_effect=[descriptor, changed]):
            with self.assertRaisesRegex(ing.FileChangedError, "while hashing"):
                ing.sha256_file(self.media)

    def test_hash_probe_tool_and_input_immutability(self):
        before = self.media.read_bytes()
        info = self.media.stat()
        result = self.ingest(expected_sha256=hashlib.sha256(before).hexdigest())
        self.assertEqual(result["asset"]["sha256"], hashlib.sha256(before).hexdigest())
        self.assertEqual(result["asset"]["hash_status"], "VERIFIED")
        self.assertEqual(
            result["tool"]["sha256"], hashlib.sha256(self.tool.read_bytes()).hexdigest()
        )
        self.assertEqual(result["tool"]["path"], str(self.tool.resolve()))
        self.assertEqual(result["tool"]["version"], "ffprobe version synthetic-1")
        self.assertIn("\r\n", result["tool"]["version_stdout"])
        self.assertEqual(self.media.read_bytes(), before)
        after = self.media.stat()
        self.assertEqual(
            (info.st_size, info.st_mtime_ns, info.st_ctime_ns),
            (after.st_size, after.st_mtime_ns, after.st_ctime_ns),
        )
        self.assertEqual(
            sorted(path.name for path in self.root.iterdir()),
            sorted([self.media.name, self.tool.name]),
        )

    def test_original_stdout_exact_and_normalized_metadata(self):
        self.stdout = b" \r\n" + self.stdout.replace(b"\n", b"\r\n") + b"\t\r\n"
        record = self.ingest()["metadata_record"]
        self.assertEqual(record["stdout_json"], self.stdout.decode("utf-8"))
        self.assertEqual(record["parsed_metadata"], json.loads(self.stdout))
        normalized = record["normalized"]
        video, audio = normalized["streams"]
        self.assertEqual(video["index"], 0)
        self.assertEqual((video["width"], video["height"]), (1920, 1080))
        self.assertEqual(video["sample_aspect_ratio"], "1:1")
        self.assertEqual(video["display_aspect_ratio"], "16:9")
        self.assertEqual(video["avg_frame_rate_exact"], "30000/1001")
        self.assertEqual(video["nb_frames"], "300")
        self.assertEqual(video["duration"], "10.010000")
        self.assertEqual(video["color_transfer"], "bt709")
        self.assertEqual(audio["sample_rate"], "48000")
        self.assertEqual(audio["r_frame_rate"], "0/0")
        self.assertIsNone(audio["r_frame_rate_exact"])
        self.assertEqual(normalized["count_method"], "NOT_INDEPENDENTLY_COUNTED")
        self.assertEqual(video["status"], ing.METADATA_REPORTED)
        self.assertIn("tags", record["parsed_metadata"]["format"])
        self.assertEqual(record["record_sha256"], ing.canonical_record_sha256(record))

    def test_missing_metadata_is_none_not_invented(self):
        self.stdout = (FIXTURES / "probe_missing.json").read_bytes()
        normalized = self.ingest()["metadata_record"]["normalized"]
        stream = normalized["streams"][0]
        for field in (
            "codec_name",
            "width",
            "height",
            "nb_frames",
            "time_base",
            "time_base_exact",
        ):
            self.assertIsNone(stream[field])
        self.assertIsNone(normalized["container"]["duration"])
        self.assertEqual(normalized["streams"][0]["r_frame_rate"], "0/0")

    def test_na_strings_are_preserved(self):
        self.stdout = b'{"streams":[{"nb_frames":"N/A","duration":"N/A"}]}'
        stream = self.ingest()["metadata_record"]["normalized"]["streams"][0]
        self.assertEqual(stream["nb_frames"], "N/A")
        self.assertEqual(stream["duration"], "N/A")

    def test_source_extensions_and_supported_container_aliases(self):
        for extension, name in (
            (".mp4", "mov,mp4,m4a,3gp,3g2,mj2"),
            (".webm", "matroska,webm"),
            (".WAV", "wav"),
        ):
            with self.subTest(extension=extension):
                renamed = self.media.with_suffix(extension)
                if renamed != self.media:
                    self.media.rename(renamed)
                    self.media = renamed
                self.stdout = json.dumps(
                    {"streams": [], "format": {"format_name": name}}
                ).encode("utf-8")
                record = self.ingest()["metadata_record"]
                self.assertEqual(record["normalized"]["container"]["format_name"], name)
        for extension in (".ffconcat", ".m3u8", ".png", ".avi"):
            path = self.root / ("not-authorized" + extension)
            path.write_bytes(b"synthetic bytes")
            self.run.reset_mock()
            with (
                self.subTest(extension=extension),
                self.assertRaisesRegex(ing.IngestionError, "source extension"),
            ):
                ing.ingest_media(path, ffprobe=self.tool)
            self.run.assert_not_called()

    def test_known_unsupported_reported_format_is_rejected(self):
        for name in ("concat", "hls", "image2", "image2pipe", "mov,concat", ""):
            with (
                self.subTest(name=name),
                self.assertRaisesRegex(
                    ing.ProbeError, "unsupported reported container"
                ),
            ):
                self.stdout = json.dumps({"format": {"format_name": name}}).encode(
                    "utf-8"
                )
                self.ingest()
        # The normalizer retains unknown historical metadata; only live ingestion
        # enforces the source-format boundary. Missing format_name is still None.
        self.assertEqual(
            ing.normalize_metadata({"format": {"format_name": "image2"}})["container"][
                "format_name"
            ],
            "image2",
        )
        self.stdout = b'{"streams":[],"format":{}}'
        self.assertIsNone(
            self.ingest()["metadata_record"]["normalized"]["container"]["format_name"]
        )

    def test_disguised_concat_playlist_and_image_sequence_probe_errors(self):
        for format_name, payload in (
            ("concat", b"ffconcat version 1.0\nfile 'unhashed.mp4'\n"),
            ("hls", b"#EXTM3U\nunhashed.ts\n"),
            ("image2", b"\x89PNG\r\n\x1a\nSynthetic image sequence member"),
        ):
            with self.subTest(format_name=format_name):
                self.media.write_bytes(payload)  # Intentionally disguised as .mp4.

                def rejected(command, **kwargs):
                    result = self.fake_run(command, **kwargs)
                    if command[1:] != ["-version"]:
                        return subprocess.CompletedProcess(
                            command,
                            1,
                            b"",
                            ("Format " + format_name + " not on whitelist").encode(
                                "utf-8"
                            ),
                        )
                    return result

                self.run.side_effect = rejected
                before = self.media.read_bytes()
                with self.assertRaisesRegex(ing.ProbeError, "not on whitelist"):
                    self.ingest()
                self.assertEqual(self.media.read_bytes(), before)
                self.assertFalse((self.root / "unhashed.mp4").exists())

    def test_expected_hash_mismatch_before_probe(self):
        with self.assertRaisesRegex(ing.IngestionError, "SHA256 mismatch"):
            self.ingest(expected_sha256="0" * 64)
        self.run.assert_not_called()
        for bad in ("abc", 123, "g" * 64):
            with self.subTest(bad=bad), self.assertRaises(ing.IngestionError):
                ing.sha256_file(self.media, expected_sha256=bad)

    def test_reject_urls_options_missing_directory_and_special_file(self):
        bad_paths = [
            "//invalid.test/share/media.bin",
            "\\\\invalid.test\\share\\media.bin",
            "https://invalid.test/media",
            "file:///tmp/a",
            "pipe:0",
            "data:blob",
            "-show_frames",
            self.root,
            self.root / "missing.bin",
        ]
        if Path("/dev/null").exists():
            bad_paths.append("/dev/null")
        for value in bad_paths:
            with self.subTest(value=value), self.assertRaises(ing.IngestionError):
                ing.ingest_media(value, ffprobe=self.tool)
        self.run.assert_not_called()

    def test_invalid_media_exit_is_explicit(self):
        def invalid(command, **kwargs):
            result = self.fake_run(command, **kwargs)
            if command[1:] != ["-version"]:
                return subprocess.CompletedProcess(
                    command, 1, b"", b"Invalid data found when processing input"
                )
            return result

        self.run.side_effect = invalid
        with self.assertRaisesRegex(ing.ProbeError, "Invalid data"):
            self.ingest()

    def test_invalid_json_and_metadata_are_errors(self):
        for text in (
            b"not json",
            b"[]",
            b"{}",
            b'{"streams":null}',
            b'{"format":[]}',
            b'{"streams":[1]}',
            b'{"streams":[],"streams":[]}',
            b'{"error":{"code":-1}}',
            b'{"format":{"duration":NaN}}',
            b'{"streams":[{"width":"1920"}]}',
            b'{"streams":[{"width":-1}]}',
            b'{"streams":[],"extra":1e999}',
            b'{"streams":[{"index":true}]}',
            b'{"streams":[{"time_base":"0/0"}]}',
            b'{"streams":[{"r_frame_rate":"-1/2"}]}',
            b'{"streams":[{"index":0},{"index":0}]}',
            b"\xff",
        ):
            with self.subTest(text=text), self.assertRaises(ing.ProbeError):
                self.stdout = text
                self.ingest()

    def test_timeout_spawn_errors_and_empty_version(self):
        self.run.side_effect = subprocess.TimeoutExpired("ffprobe", 0.01)
        with self.assertRaisesRegex(ing.ProbeError, "timed out"):
            self.ingest(timeout=0.01)
        self.run.side_effect = PermissionError("not executable")
        with self.assertRaisesRegex(ing.ProbeError, "cannot execute"):
            self.ingest()
        self.run.side_effect = lambda command, **kwargs: subprocess.CompletedProcess(
            command, 0, b"", b""
        )
        with self.assertRaisesRegex(ing.ProbeError, "empty version"):
            self.ingest()
        self.which.return_value = None
        with self.assertRaisesRegex(ing.ProbeError, "not found"):
            self.ingest()

    def test_timeout_must_be_finite_positive(self):
        for value in (0, -1, float("inf"), float("nan"), True, "1"):
            with self.subTest(value=value), self.assertRaises(ing.IngestionError):
                self.ingest(timeout=value)
        self.run.assert_not_called()

    def test_changed_media_rejected_even_on_probe_error(self):
        original = self.fake_run

        def changed(command, **kwargs):
            result = original(command, **kwargs)
            if command[1:] != ["-version"]:
                self.media.write_bytes(b"modified while probing")
                raise ing.ProbeError("also failed")
            return result

        self.run.side_effect = changed
        with self.assertRaises(ing.FileChangedError):
            self.ingest()

    def test_replaced_and_deleted_input_rejected(self):
        original = self.fake_run
        for action in ("replace", "delete"):
            with self.subTest(action=action):
                self.media.write_bytes(b"original bytes")

                def changed(command, **kwargs):
                    result = original(command, **kwargs)
                    if command[1:] != ["-version"]:
                        if action == "replace":
                            replacement = self.root / "replacement"
                            replacement.write_bytes(b"original bytes")
                            replacement.replace(self.media)
                        else:
                            self.media.unlink()
                    return result

                self.run.side_effect = changed
                with self.assertRaises(ing.FileChangedError):
                    self.ingest()

    def test_change_during_hash_is_rejected(self):
        original = ing._hash_file

        def changed(path, baseline):
            digest = original(path, baseline)
            if path == self.media.resolve():
                path.write_bytes(b"changed after streaming hash")
            return digest

        with (
            patch.object(ing, "_hash_file", side_effect=changed),
            self.assertRaises(ing.FileChangedError),
        ):
            self.ingest()

    def test_changed_tool_is_rejected(self):
        original = self.fake_run

        def changed(command, **kwargs):
            result = original(command, **kwargs)
            if command[1:] != ["-version"]:
                self.tool.write_bytes(b"modified executable")
            return result

        self.run.side_effect = changed
        with self.assertRaises(ing.FileChangedError):
            self.ingest()


class ExactTimeTests(unittest.TestCase):
    def test_exact_pts_positive_negative_and_large(self):
        self.assertEqual(ing.pts_to_timestamp(1001, "1/30000"), "1001/30000")
        self.assertEqual(ing.pts_to_timestamp(-3, "2/6"), "-1/1")
        self.assertEqual(ing.pts_to_timestamp(0, "1/90000"), "0/1")
        self.assertEqual(ing.pts_to_timestamp(10**30, "1/3"), f"{10**30}/3")

    def test_strict_time_base_and_pts_types(self):
        for value in (
            "0/0",
            "0/1",
            "1/0",
            "-1/3",
            "1/-3",
            "1.0/3",
            "1e3",
            "NaN",
            "inf",
            "1/2/3",
            " 1/2",
            0.1,
            None,
        ):
            with self.subTest(value=value), self.assertRaises(ing.IngestionError):
                ing.parse_time_base(value)
        for pts in (True, 1.0, "1"):
            with self.subTest(pts=pts), self.assertRaises(ing.IngestionError):
                ing.pts_to_timestamp(pts, "1/2")

    def test_seconds_strings_and_duration(self):
        self.assertEqual(ing.parse_seconds("12.500"), ing.parse_seconds("25/2"))
        self.assertEqual(ing.parse_seconds("-0.5"), ing.parse_seconds("-1/2"))
        for value in ("00:00:01", "1e2", "1/0", "NaN", "inf", 1, "1/-2", "1.2.3"):
            with self.subTest(value=value), self.assertRaises(ing.IngestionError):
                ing.parse_seconds(value)
        for duration in ("0", "-0.1"):
            with self.subTest(duration=duration), self.assertRaises(ing.IngestionError):
                ing.make_interval(
                    "interval", "asset", asset_sha256=None, requested_duration=duration
                )

    def test_endpoint_pts_are_independent_exact_native_values(self):
        for endpoint in ("source", "render_input", "output"):
            with self.subTest(endpoint=endpoint):
                mapping = ing.make_frame_mapping(
                    "mapping",
                    **UNKNOWN_MAPPING_HASHES,
                    **{
                        endpoint + "_asset_id": "asset",
                        endpoint + "_pts": -1001,
                        endpoint + "_time_base": "2/60000",
                    },
                )
                self.assertEqual(mapping[endpoint + "_timestamp"], "-1001/30000")
                self.assertIsNone(mapping[endpoint + "_stream_index"])
                self.assertIsNone(mapping[endpoint + "_frame_index_convention"])
                for other in {"source", "render_input", "output"} - {endpoint}:
                    self.assertIsNone(mapping[other + "_pts"])
                    self.assertIsNone(mapping[other + "_timestamp"])
                for partial in (
                    {endpoint + "_pts": 0},
                    {endpoint + "_time_base": "1/90000"},
                    {endpoint + "_pts": 0, endpoint + "_time_base": "0/0"},
                ):
                    with self.assertRaises(ing.IngestionError):
                        ing.make_frame_mapping(
                            "mapping", **UNKNOWN_MAPPING_HASHES, **partial
                        )
        mapping = ing.make_frame_mapping(
            "mapping", **UNKNOWN_MAPPING_HASHES, output_frame_index=0
        )
        self.assertIsNone(mapping["output_frame_index_convention"])

    def test_request_never_becomes_selected_pts(self):
        interval = ing.make_interval(
            "interval",
            "asset",
            asset_sha256=None,
            requested_start="12.500",
            requested_duration="3/2",
        )
        self.assertEqual(interval["requested"]["seek_timestamp"], "12.500")
        self.assertIsNone(interval["selected"]["timestamp"])
        self.assertEqual(interval["selected"]["method"], "UNSELECTED")
        with self.assertRaises(ing.IngestionError):
            ing.make_interval(
                "interval",
                "asset",
                asset_sha256=None,
                native_pts=5,
                time_base="1/90000",
            )

    def test_canonical_digest_order_and_tamper(self):
        first = {"id": "record", "raw": {"z": 1, "a": "é"}}
        second = {"raw": {"a": "é", "z": 1}, "id": "record", "record_sha256": "ignored"}
        self.assertEqual(
            ing.canonical_record_sha256(first), ing.canonical_record_sha256(second)
        )
        second["raw"]["z"] = 2
        self.assertNotEqual(
            ing.canonical_record_sha256(first), ing.canonical_record_sha256(second)
        )
        for value in (float("nan"), float("inf"), {1: "non-string key"}):
            with (
                self.subTest(value=value),
                self.assertRaises(ing.ProvenanceValidationError),
            ):
                ing.canonical_record_sha256({"value": value})


@unittest.skipUnless(
    HAS_SCHEMA, "jsonschema/referencing unavailable; stdlib tests still run"
)
class ManifestTests(ProbeFixture):
    def manifest(self):
        result = self.ingest()
        return ing.build_manifest(
            manifest_id="manifest",
            assets=[result["asset"]],
            metadata_records=[result["metadata_record"]],
            tools=[result["tool"]],
            frame_mappings=[
                ing.make_frame_mapping(
                    "mapping",
                    source_asset_id="asset-1",
                    **{
                        **UNKNOWN_MAPPING_HASHES,
                        "source_asset_sha256": result["asset"]["sha256"],
                    },
                )
            ],
        )

    def graph(self, established=False):
        source = ing.make_unknown_asset(
            "source", roles=("source",), reason="Historical source not supplied"
        )
        frame = ing.make_unknown_asset(
            "frame",
            roles=("extracted_frame",),
            parent_ids=("source",),
            availability="MISSING",
            reason="Historical extracted image missing",
        )
        render_input = ing.make_unknown_asset(
            "render-input",
            roles=("render_input", "intermediate"),
            parent_ids=("frame",),
            availability="EXTERNAL",
            reason="Externally prepared render input not supplied",
        )
        output = ing.make_unknown_asset(
            "output",
            roles=("final_output",),
            parent_ids=("render-input",),
            reason="Historical final output not supplied",
        )
        if established:
            for asset in (source, frame, render_input, output):
                path = self.root / (asset["id"] + ".synthetic")
                path.write_bytes(("Synthetic bytes for " + asset["id"]).encode("ascii"))
                asset.update(
                    path=str(path.resolve()),
                    availability="LOCAL",
                    size_bytes=path.stat().st_size,
                    sha256=ing.sha256_file(path),
                    hash_status="VERIFIED",
                    reason="Synthetic file bytes actually hashed in this test; no real chain asserted",
                )
        selected_pts = ing.make_pts_evidence(
            "selected-source-pts",
            "source",
            asset_sha256=source["sha256"],
            stream_index=0,
            native_pts=3003,
            time_base="1/90000",
            raw_measurements={"pts": 3003},
            reason="Synthetic selected source anchor",
        )
        interval = ing.make_interval(
            "source-interval",
            "source",
            asset_sha256=source["sha256"],
            requested_start="0.030",
            requested_duration="1",
            stream_index=0,
            native_pts=3003,
            time_base="1/90000",
            evidence_refs=("selected-source-pts",),
        )
        stages = [
            ing.make_stage(
                "extract",
                kind="extraction",
                inputs=[source],
                outputs=[frame],
                interval_ids=("source-interval",),
                reason="Historical only",
            ),
            ing.make_stage(
                "prepare",
                kind="transform",
                inputs=[frame],
                outputs=[render_input],
                reason="Unknown command",
            ),
            ing.make_stage(
                "render",
                kind="render",
                inputs=[render_input],
                outputs=[output],
                reason="Historical only",
            ),
        ]
        mapping = ing.make_frame_mapping(
            "mapping",
            source_asset_id="source",
            source_asset_sha256=source["sha256"],
            extracted_asset_sha256=frame["sha256"],
            render_input_asset_sha256=render_input["sha256"],
            output_asset_sha256=output["sha256"],
            source_stream_index=0,
            source_frame_index=1001,
            source_frame_index_convention=ing.FRAME_INDEX_CONVENTION,
            source_pts=3003,
            source_time_base="1/90000",
            extracted_asset_id="frame",
            extraction_stage_id="extract",
            extraction_identity="supplied-log:frame-1001",
            render_input_asset_id="render-input",
            render_input_stream_index=2,
            render_input_frame_index=0,
            render_input_frame_index_convention=ing.FRAME_INDEX_CONVENTION,
            render_input_pts=-17,
            render_input_time_base="1001/60000",
            output_asset_id="output",
            output_stream_index=3,
            output_frame_index=49,
            output_frame_index_convention=ing.FRAME_INDEX_CONVENTION,
            output_pts=147147,
            output_time_base="1/90000",
            interval_id="source-interval",
        )
        records = [selected_pts]
        if established:
            records.append(
                ing.make_correspondence_evidence(
                    "proof",
                    mapping,
                    method="SOURCE_FRAME_TRACE",
                    raw_measurements={
                        "trace": "Synthetic trace assertion, not real evidence"
                    },
                    reason="Synthetic caller-supplied correspondence trace",
                )
            )
            mapping["status"] = "ESTABLISHED"
            mapping["evidence_refs"] = ["proof"]
            reseal(mapping)
        return ing.build_manifest(
            manifest_id="graph",
            assets=[source, frame, render_input, output],
            intervals=[interval],
            stages=stages,
            frame_mappings=[mapping],
            metadata_records=records,
        )

    def with_count(self, status=ing.METADATA_REPORTED, count=3):
        graph = self.graph()
        interval = graph["intervals"][0]
        method = (
            "EXTERNAL_DECODED_PRESENTATION_COUNT"
            if status == "VERIFIED"
            else "METADATA_FIELD"
        )
        interval["selected"].update(
            frame_count=count,
            count_status=status,
            counting_method=method,
            count_evidence_refs=["count"],
        )
        reseal(interval)
        graph["metadata_records"].append(
            ing.make_frame_count_evidence(
                "count",
                "source",
                asset_sha256=interval["asset_sha256"],
                interval=interval,
                stream_index=0,
                frame_count=count,
                counting_method=method,
                status=status,
                raw_measurements={"frame_count": count},
                reason="Synthetic caller-supplied count claim; no counter executed",
            )
        )
        return graph

    def add_stream_metadata(self, graph, endpoint):
        mapping = graph["frame_mappings"][0]
        parsed = {
            "streams": [
                {
                    "index": mapping[endpoint + "_stream_index"],
                    "codec_type": "video",
                    "time_base": mapping[endpoint + "_time_base"],
                }
            ]
        }
        graph["metadata_records"].append(
            reseal(
                {
                    "id": endpoint + "-probe",
                    "kind": "ffprobe",
                    "asset_id": mapping[endpoint + "_asset_id"],
                    "asset_sha256": mapping[endpoint + "_asset_sha256"],
                    "tool_id": None,
                    "tool_sha256": None,
                    "command": None,
                    "stdout_json": json.dumps(parsed),
                    "parsed_metadata": parsed,
                    "normalized": ing.normalize_metadata(parsed),
                    "status": ing.METADATA_REPORTED,
                    "reason": "Synthetic supplied stream metadata",
                }
            )
        )

    def identity_manifest(self, kind):
        result = self.ingest()
        asset, tool = result["asset"], result["tool"]
        records, intervals, mappings = [], [], []
        if kind == "ffprobe":
            records.append(result["metadata_record"])
            target_id = records[0]["id"]
        elif kind == "interval":
            intervals.append(
                ing.make_interval(
                    "request",
                    asset["id"],
                    asset_sha256=asset["sha256"],
                    requested_start="0",
                    requested_duration="1",
                )
            )
            target_id = "request"
        elif kind == "frame_mapping":
            mappings.append(
                ing.make_frame_mapping(
                    "mapping",
                    source_asset_id=asset["id"],
                    **{
                        **UNKNOWN_MAPPING_HASHES,
                        "source_asset_sha256": asset["sha256"],
                    },
                )
            )
            target_id = "mapping"
        else:
            pts = ing.make_pts_evidence(
                "pts",
                asset["id"],
                asset_sha256=asset["sha256"],
                stream_index=0,
                native_pts=3003,
                time_base="1/90000",
                raw_measurements={"pts": 3003},
                reason="Synthetic evidence",
                tool_id=tool["id"] if kind == "selected_pts" else None,
                tool_sha256=tool["sha256"] if kind == "selected_pts" else None,
            )
            records.append(pts)
            target_id = "pts"
            if kind == "frame_count":
                interval = ing.make_interval(
                    "counted-interval",
                    asset["id"],
                    asset_sha256=asset["sha256"],
                    requested_duration="1",
                    stream_index=0,
                    native_pts=3003,
                    time_base="1/90000",
                    evidence_refs=("pts",),
                    frame_count=3,
                    count_status="VERIFIED",
                    counting_method="EXTERNAL_DECODED_PRESENTATION_COUNT",
                    count_evidence_refs=("count",),
                )
                intervals.append(interval)
                records.append(
                    ing.make_frame_count_evidence(
                        "count",
                        asset["id"],
                        asset_sha256=asset["sha256"],
                        interval=interval,
                        stream_index=0,
                        frame_count=3,
                        status="VERIFIED",
                        counting_method="EXTERNAL_DECODED_PRESENTATION_COUNT",
                        raw_measurements={"count": 3},
                        reason="Synthetic external count claim",
                        tool_id=tool["id"],
                        tool_sha256=tool["sha256"],
                    )
                )
                target_id = "count"
        manifest = ing.build_manifest(
            manifest_id="identity",
            assets=[asset],
            tools=[tool],
            metadata_records=records,
            intervals=intervals,
            frame_mappings=mappings,
        )
        target = next(
            record
            for group in ("metadata_records", "intervals", "frame_mappings")
            for record in manifest[group]
            if record["id"] == target_id
        )
        return manifest, target

    def assert_invalid(self, manifest, pattern=None):
        context = (
            self.assertRaisesRegex(ing.ProvenanceValidationError, pattern)
            if pattern
            else self.assertRaises(ing.ProvenanceValidationError)
        )
        with context:
            ing.validate_manifest(manifest)

    def test_metadata_only_unknown_mapping_accepted(self):
        manifest = self.manifest()
        ing.validate_manifest(manifest)
        mapping = manifest["frame_mappings"][0]
        self.assertEqual(mapping["status"], ing.UNCONFIRMED)
        self.assertIsNone(mapping["source_frame_index"])
        self.assertTrue(mapping["reason"])
        self.assertEqual(manifest["stages"], [])

    def test_selected_native_pts_not_requested_timestamp(self):
        manifest = self.manifest()
        evidence = ing.make_pts_evidence(
            "pts",
            "asset-1",
            asset_sha256=manifest["assets"][0]["sha256"],
            stream_index=0,
            native_pts=1126125,
            time_base="1/90000",
            raw_measurements={"pts": 1126125},
            reason="Synthetic PTS evidence",
        )
        interval = ing.make_interval(
            "interval",
            "asset-1",
            asset_sha256=manifest["assets"][0]["sha256"],
            requested_start="12.500",
            requested_duration="1",
            stream_index=0,
            native_pts=1126125,
            time_base="1/90000",
            evidence_refs=("pts",),
        )
        manifest["metadata_records"].append(evidence)
        manifest["intervals"].append(interval)
        ing.validate_manifest(manifest)
        self.assertEqual(interval["selected"]["timestamp"], "1001/80")
        self.assertNotEqual(
            ing.parse_seconds(interval["selected"]["timestamp"]),
            ing.parse_seconds("12.500"),
        )
        interval["selected"]["timestamp"] = "25/2"
        reseal(interval)
        self.assert_invalid(manifest, "timestamp mismatch")

    def test_selection_evidence_stream_timebase_and_asset_consistency(self):
        for key, value in (
            ("stream_index", 99),
            ("time_base", "1/1000"),
            ("asset_id", "absent"),
        ):
            with self.subTest(key=key):
                manifest = self.manifest()
                evidence = ing.make_pts_evidence(
                    "pts",
                    "asset-1",
                    asset_sha256=manifest["assets"][0]["sha256"],
                    stream_index=0,
                    native_pts=1001,
                    time_base="1/90000",
                    raw_measurements={"pts": 1001},
                    reason="Synthetic",
                )
                evidence[key] = value
                evidence["timestamp"] = ing.pts_to_timestamp(
                    evidence["native_pts"], evidence["time_base"]
                )
                manifest["metadata_records"].append(reseal(evidence))
                self.assert_invalid(manifest)

    def test_counts_and_equal_hashes_are_not_frame_identity(self):
        manifest = self.manifest()
        source = copy.deepcopy(manifest["assets"][0])
        source["id"] = "equal-byte-input"
        manifest["assets"].append(source)
        mapping = manifest["frame_mappings"][0]
        mapping["status"] = "ESTABLISHED"
        mapping["evidence_refs"] = [manifest["metadata_records"][0]["id"]]
        reseal(mapping)
        self.assert_invalid(manifest)
        graph = self.graph(established=True)
        graph["metadata_records"] = [
            record
            for record in graph["metadata_records"]
            if record["kind"] != "frame_correspondence"
        ]
        mapping = graph["frame_mappings"][0]
        mapping["status"] = "ESTABLISHED"
        mapping["evidence_refs"] = ["count-record"]
        graph["metadata_records"].append(
            ing.make_pts_evidence(
                "count-record",
                "source",
                asset_sha256=graph["assets"][0]["sha256"],
                stream_index=0,
                native_pts=3003,
                time_base="1/90000",
                raw_measurements={"source_count": 300, "output_count": 300},
                reason="Counts only",
            )
        )
        reseal(mapping)
        self.assert_invalid(graph, "alone cannot establish")

    def test_complete_historical_graph_and_independent_frame_coordinates(self):
        graph = self.graph()
        ing.validate_manifest(graph)
        mapping = graph["frame_mappings"][0]
        self.assertEqual(
            (
                mapping["source_frame_index"],
                mapping["render_input_frame_index"],
                mapping["output_frame_index"],
            ),
            (1001, 0, 49),
        )
        for asset in graph["assets"]:
            self.assertIsNone(asset["sha256"])
            self.assertEqual(asset["hash_status"], "UNKNOWN")
        for stage in graph["stages"]:
            self.assertIsNone(stage["command"])
            self.assertEqual(stage["status"], "UNKNOWN")
        self.assertEqual(mapping["status"], ing.UNCONFIRMED)
        self.assertEqual(mapping["render_input_timestamp"], "-17017/60000")
        self.assertEqual(mapping["output_timestamp"], "49049/30000")
        self.assertEqual(
            mapping["source_frame_index_convention"], ing.FRAME_INDEX_CONVENTION
        )
        self.assertEqual(mapping["interval_id"], graph["intervals"][0]["id"])
        self.assertEqual(graph["stages"][0]["interval_ids"], ["source-interval"])
        established = self.graph(established=True)
        ing.validate_manifest(established)
        self.assertEqual(established["frame_mappings"][0]["status"], "ESTABLISHED")
        self.assertTrue(
            all(asset["hash_status"] == "VERIFIED" for asset in established["assets"])
        )

    def test_partial_coordinates_and_missing_interval_remain_unconfirmed(self):
        graph = self.graph()
        mapping = graph["frame_mappings"][0]
        for endpoint in ("source", "render_input", "output"):
            for suffix in (
                "_stream_index",
                "_frame_index",
                "_frame_index_convention",
                "_pts",
                "_time_base",
                "_timestamp",
            ):
                mapping[endpoint + suffix] = None
        del mapping["interval_id"]
        graph["stages"][0]["interval_ids"] = []
        reseal(mapping)
        ing.validate_manifest(graph)
        self.assertEqual(mapping["status"], ing.UNCONFIRMED)
        self.assertTrue(all(asset["sha256"] is None for asset in graph["assets"]))

    def test_each_endpoint_timestamp_stream_and_time_base_are_checked(self):
        for endpoint in ("source", "render_input", "output"):
            for bad in ("timestamp", "stream_index", "time_base"):
                with self.subTest(endpoint=endpoint, bad=bad):
                    graph = self.graph()
                    self.add_stream_metadata(graph, endpoint)
                    mapping = graph["frame_mappings"][0]
                    if bad == "timestamp":
                        mapping[endpoint + "_timestamp"] = "999/1"
                    elif bad == "stream_index":
                        mapping[endpoint + "_stream_index"] = 99
                    else:
                        mapping[endpoint + "_time_base"] = "1/1000"
                        mapping[endpoint + "_timestamp"] = ing.pts_to_timestamp(
                            mapping[endpoint + "_pts"], "1/1000"
                        )
                    reseal(mapping)
                    self.assert_invalid(
                        graph, "timestamp mismatch|stream index|time base conflicts"
                    )
        graph = self.graph()
        self.add_stream_metadata(graph, "output")
        mapping = graph["frame_mappings"][0]
        mapping["output_time_base"] = "2/180000"
        reseal(mapping)
        ing.validate_manifest(graph)

    def test_equal_endpoint_pts_do_not_establish_source_correspondence(self):
        graph = self.graph()
        mapping = graph["frame_mappings"][0]
        for endpoint in ("render_input", "output"):
            for suffix in ("_pts", "_time_base", "_timestamp"):
                mapping[endpoint + suffix] = mapping["source" + suffix]
        reseal(mapping)
        ing.validate_manifest(graph)
        self.assertEqual(mapping["status"], ing.UNCONFIRMED)
        self.assertEqual(mapping["evidence_refs"], [])

    def test_frame_indices_require_explicit_presentation_conventions(self):
        for endpoint in ("source", "render_input", "output"):
            for bad in ("missing-convention", "one-based", "missing-index"):
                with self.subTest(endpoint=endpoint, bad=bad):
                    graph = self.graph()
                    mapping = graph["frame_mappings"][0]
                    if bad == "missing-index":
                        mapping[endpoint + "_frame_index"] = None
                    else:
                        mapping[endpoint + "_frame_index_convention"] = (
                            None if bad == "missing-convention" else "ONE_BASED"
                        )
                    reseal(mapping)
                    self.assert_invalid(graph)

    def test_interval_links_require_existing_source_and_extraction_membership(self):
        for bad in (
            "missing-mapping-interval",
            "missing-stage-interval",
            "mapping-asset",
            "stage-asset",
            "not-in-extraction",
            "unselected",
            "anchor-pts",
            "anchor-stream",
            "anchor-time-base",
        ):
            with self.subTest(bad=bad):
                graph = self.graph()
                mapping = graph["frame_mappings"][0]
                if bad == "missing-mapping-interval":
                    mapping["interval_id"] = "absent"
                elif bad == "missing-stage-interval":
                    graph["stages"][0]["interval_ids"] = ["absent"]
                elif bad in ("mapping-asset", "stage-asset"):
                    graph["intervals"].append(
                        ing.make_interval(
                            "other-interval",
                            "render-input",
                            asset_sha256=None,
                            requested_start="1",
                        )
                    )
                    if bad == "mapping-asset":
                        mapping["interval_id"] = "other-interval"
                    else:
                        graph["stages"][0]["interval_ids"] = ["other-interval"]
                elif bad == "not-in-extraction":
                    graph["stages"][0]["interval_ids"] = []
                elif bad == "unselected":
                    graph["intervals"][0] = ing.make_interval(
                        "source-interval",
                        "source",
                        asset_sha256=None,
                        requested_start="0.030",
                    )
                elif bad == "anchor-stream":
                    mapping["source_stream_index"] = 1
                else:
                    if bad == "anchor-pts":
                        mapping["source_pts"] += 1
                    else:
                        mapping["source_time_base"] = "1/1000"
                    mapping["source_timestamp"] = ing.pts_to_timestamp(
                        mapping["source_pts"], mapping["source_time_base"]
                    )
                reseal(mapping)
                self.assert_invalid(graph)

    def test_interval_link_is_bound_into_correspondence_evidence(self):
        graph = self.graph(established=True)
        proof = next(
            record
            for record in graph["metadata_records"]
            if record["kind"] == "frame_correspondence"
        )
        proof["interval_id"] = None
        reseal(proof)
        self.assert_invalid(graph, "evidence conflicts")

    def test_established_requires_verified_hash_for_each_mapped_asset(self):
        for index in range(4):
            with self.subTest(index=index):
                graph = self.graph(established=True)
                asset = graph["assets"][index]
                asset.update(
                    sha256=None,
                    hash_status="UNKNOWN",
                    availability="MISSING",
                    size_bytes=None,
                    reason="Synthetic evidence withheld; hash unknown",
                )
                for stage in graph["stages"]:
                    for link in stage["inputs"] + stage["outputs"]:
                        if link["asset_id"] == asset["id"]:
                            link["sha256"] = None
                self.assert_invalid(graph, "SHA256 snapshot mismatch")
                # Demoting the mapping cannot make stale evidence identity valid.
                mapping = graph["frame_mappings"][0]
                mapping["status"] = ing.UNCONFIRMED
                reseal(mapping)
                self.assert_invalid(graph, "SHA256 snapshot mismatch")

    def test_interval_mapping_status_defaults_unknown_and_requires_linked_proof(self):
        graph = self.graph()
        interval = graph["intervals"][0]
        self.assertEqual(interval["source_mapping_status"], ing.UNCONFIRMED)
        interval["source_mapping_status"] = "ESTABLISHED"
        reseal(interval)
        self.assert_invalid(graph, "linked ESTABLISHED")
        graph = self.graph(established=True)
        graph["intervals"][0]["source_mapping_status"] = "ESTABLISHED"
        reseal(graph["intervals"][0])
        ing.validate_manifest(graph)

    def test_interval_counts_default_null_unknown_and_never_inferred(self):
        for interval in (
            self.graph()["intervals"][0],
            ing.make_interval(
                "request", "source", asset_sha256=None, requested_start="1"
            ),
        ):
            selected = interval["selected"]
            self.assertIsNone(selected["frame_count"])
            self.assertEqual(selected["count_status"], "UNKNOWN")
            self.assertIsNone(selected["counting_method"])
            self.assertEqual(selected["count_evidence_refs"], [])
            self.assertEqual(interval["source_mapping_status"], ing.UNCONFIRMED)
        self.run.assert_not_called()

    def test_reported_and_external_count_claims_do_not_establish_identity(self):
        for status, count in (
            (ing.METADATA_REPORTED, 3),
            ("VERIFIED", 3),
            (ing.METADATA_REPORTED, 0),
        ):
            with self.subTest(status=status, count=count):
                graph = self.with_count(status, count)
                ing.validate_manifest(graph)
                self.assertEqual(
                    graph["intervals"][0]["selected"]["frame_count"], count
                )
                self.assertEqual(graph["frame_mappings"][0]["status"], ing.UNCONFIRMED)
                self.assertEqual(
                    graph["metadata_records"][-1]["raw_measurements"],
                    {"frame_count": count},
                )
        self.run.assert_not_called()

    def test_count_status_method_and_typed_evidence_must_agree(self):
        for bad in (
            "unknown-zero",
            "unknown-method",
            "unknown-evidence",
            "null-count",
            "wrong-method",
            "missing-evidence",
            "pts-not-count",
            "absent-evidence",
            "record-count",
            "record-status",
            "record-stream",
            "record-asset",
            "record-interval",
            "other-interval",
            "unselected",
        ):
            with self.subTest(bad=bad):
                graph = self.with_count()
                interval = graph["intervals"][0]
                selected = interval["selected"]
                evidence = graph["metadata_records"][-1]
                if bad.startswith("unknown-"):
                    selected.update(
                        frame_count=None,
                        count_status="UNKNOWN",
                        counting_method=None,
                        count_evidence_refs=[],
                    )
                    if bad == "unknown-zero":
                        selected["frame_count"] = 0
                    elif bad == "unknown-method":
                        selected["counting_method"] = "METADATA_FIELD"
                    else:
                        selected["count_evidence_refs"] = ["count"]
                elif bad == "null-count":
                    selected["frame_count"] = None
                elif bad == "wrong-method":
                    selected["count_status"] = "VERIFIED"
                elif bad == "missing-evidence":
                    selected["count_evidence_refs"] = []
                elif bad == "pts-not-count":
                    selected["count_evidence_refs"] = ["selected-source-pts"]
                elif bad == "absent-evidence":
                    selected["count_evidence_refs"] = ["absent"]
                elif bad == "record-count":
                    evidence["frame_count"] = 4
                elif bad == "record-status":
                    evidence.update(
                        status="VERIFIED",
                        counting_method="EXTERNAL_DECODED_PRESENTATION_COUNT",
                    )
                elif bad == "record-stream":
                    evidence["stream_index"] = 1
                elif bad == "record-asset":
                    evidence["asset_id"] = "render-input"
                elif bad == "record-interval":
                    evidence["interval_id"] = "absent"
                elif bad == "other-interval":
                    other = ing.make_interval(
                        "other",
                        "source",
                        asset_sha256=None,
                        stream_index=0,
                        native_pts=3003,
                        time_base="1/90000",
                        evidence_refs=("selected-source-pts",),
                    )
                    graph["intervals"].append(other)
                    evidence["interval_id"] = "other"
                else:
                    selected.update(
                        method="UNSELECTED",
                        stream_index=None,
                        native_pts=None,
                        time_base=None,
                        timestamp=None,
                        evidence_refs=[],
                    )
                    interval["status"] = "REQUESTED"
                reseal(interval)
                reseal(evidence)
                self.assert_invalid(graph)

    def test_schema_rejects_invalid_endpoint_count_and_link_types(self):
        for field, value in (
            ("output_stream_index", "3"),
            ("output_pts", True),
            ("render_input_pts", 1.5),
            ("render_input_time_base", 0.1),
            ("output_timestamp", 1),
            ("output_frame_index_convention", 0),
            ("interval_id", []),
        ):
            with self.subTest(field=field):
                graph = self.graph()
                graph["frame_mappings"][0][field] = value
                reseal(graph["frame_mappings"][0])
                self.assert_invalid(graph, "schema validation")
        for field in (
            "output_pts",
            "render_input_timestamp",
            "source_frame_index_convention",
        ):
            graph = self.graph()
            del graph["frame_mappings"][0][field]
            reseal(graph["frame_mappings"][0])
            self.assert_invalid(graph, "schema validation")
        graph = self.graph()
        graph["stages"][0]["interval_ids"] = [0]
        self.assert_invalid(graph, "schema validation")
        for field, value in (
            ("frame_count", 1.5),
            ("count_status", "COUNTED"),
            ("count_evidence_refs", "count"),
        ):
            graph = self.with_count()
            graph["intervals"][0]["selected"][field] = value
            reseal(graph["intervals"][0])
            self.assert_invalid(graph, "schema validation")

    def test_duplicate_missing_self_and_cyclic_links(self):
        for mutation in (
            "duplicate",
            "missing",
            "self",
            "cycle",
            "stage-self",
            "stage-missing-parent",
        ):
            with self.subTest(mutation=mutation):
                graph = self.graph()
                if mutation == "duplicate":
                    graph["assets"].append(copy.deepcopy(graph["assets"][0]))
                elif mutation == "missing":
                    graph["assets"][1]["parent_ids"] = ["missing"]
                elif mutation == "self":
                    graph["assets"][0]["parent_ids"] = ["source"]
                elif mutation == "cycle":
                    graph["assets"][0]["parent_ids"] = ["output"]
                elif mutation == "stage-self":
                    graph["stages"][0]["outputs"] = copy.deepcopy(
                        graph["stages"][0]["inputs"]
                    )
                else:
                    graph["assets"][1]["parent_ids"] = []
                self.assert_invalid(graph)

    def test_stage_hash_role_tool_and_config_mismatch(self):
        for key, value in (("sha256", "a" * 64), ("roles", ["other"])):
            with self.subTest(key=key):
                graph = self.graph()
                graph["stages"][0]["inputs"][0][key] = value
                self.assert_invalid(graph, "match asset")
        for field in ("tool_ids", "config_ids"):
            graph = self.graph()
            graph["stages"][0][field] = ["absent"]
            self.assert_invalid(graph, "missing")

    def test_mapping_references_roles_and_proof_coordinates(self):
        for key, value in (
            ("source_asset_id", "output"),
            ("extracted_asset_id", "absent"),
            ("extraction_stage_id", "render"),
            ("render_input_asset_id", "source"),
            ("output_asset_id", "source"),
            ("source_timestamp", "1/1"),
            ("source_frame_index", 1002),
        ):
            with self.subTest(key=key):
                graph = self.graph(established=True)
                mapping = graph["frame_mappings"][0]
                mapping[key] = value
                reseal(mapping)
                self.assert_invalid(graph)

    def clone_mapping(self, graph, mapping_id, **changes):
        mapping = copy.deepcopy(graph["frame_mappings"][0])
        mapping["id"] = mapping_id
        mapping.update(changes)
        if mapping["output_pts"] is not None and (
            "output_pts" in changes or "output_time_base" in changes
        ):
            mapping["output_timestamp"] = ing.pts_to_timestamp(
                mapping["output_pts"], mapping["output_time_base"]
            )
        return reseal(mapping)

    def establish(self, graph, mapping):
        proof = ing.make_correspondence_evidence(
            mapping["id"] + "-proof",
            mapping,
            method="SOURCE_FRAME_TRACE",
            raw_measurements={"trace": "Synthetic, not real evidence"},
            reason="Synthetic caller-supplied correspondence trace",
        )
        graph["metadata_records"].append(proof)
        mapping["status"] = "ESTABLISHED"
        mapping["evidence_refs"] = [proof["id"]]
        reseal(mapping)

    def test_same_output_frame_equivalent_rationals_accepted(self):
        # 147147/90000 and 49049/30000 are the same exact instant.
        graph = self.graph(established=True)
        mapping = graph["frame_mappings"][0]
        clone = self.clone_mapping(
            graph,
            "mapping-2",
            output_pts=49049,
            output_time_base="1/30000",
            output_timestamp="49049/30000",
        )
        graph["frame_mappings"].append(clone)
        self.establish(graph, clone)
        ing.validate_manifest(graph)
        report = ing.reconcile_output_endpoints(graph)
        groups = list(report["identified"].values())
        self.assertEqual(groups, [["mapping", "mapping-2"]])
        self.assertEqual(report["contradictions"], [])
        self.assertEqual((mapping["status"], clone["status"]), ("ESTABLISHED",) * 2)

    def test_same_output_frame_conflicting_timestamps_fail_closed(self):
        for established in (False, True):
            with self.subTest(established=established):
                graph = self.graph(established=established)
                clone = self.clone_mapping(
                    graph, "mapping-2", output_pts=147148, output_time_base="1/90000"
                )
                graph["frame_mappings"].append(clone)
                if established:
                    self.establish(graph, clone)
                self.assert_invalid(graph, "contradictory output frame coordinates")
                if established:
                    graph = self.graph(established=True)
                    clone = self.clone_mapping(
                        graph,
                        "mapping-2",
                        output_pts=147148,
                        output_time_base="1/90000",
                    )
                    graph["frame_mappings"].append(clone)
                    self.establish(graph, clone)
                    interval = graph["intervals"][0]
                    interval["source_mapping_status"] = "ESTABLISHED"
                    reseal(interval)
                    self.assert_invalid(
                        graph,
                        "invalidated ESTABLISHED mappings: \\['mapping', 'mapping-2'\\]",
                    )

    def test_dependent_interval_fails_with_contradicted_mapping(self):
        graph = self.graph(established=True)
        clone = self.clone_mapping(
            graph, "mapping-2", output_pts=147148, output_time_base="1/90000"
        )
        graph["frame_mappings"].append(clone)
        self.establish(graph, clone)
        interval = graph["intervals"][0]
        interval["source_mapping_status"] = "ESTABLISHED"
        reseal(interval)
        self.assert_invalid(graph, "dependent intervals: \\['source-interval'\\]")

    def test_different_frame_indices_equal_pts_remain_distinct(self):
        # Duplicate PTS across distinct decoded presentation frames is legitimate;
        # equal timestamps never merge or contradict distinct frame identities.
        graph = self.graph()
        graph["frame_mappings"].append(
            self.clone_mapping(graph, "mapping-2", output_frame_index=50)
        )
        ing.validate_manifest(graph)
        report = ing.reconcile_output_endpoints(graph)
        self.assertEqual(
            sorted(report["identified"]),
            ["output#3#49@" + ing.FRAME_INDEX_CONVENTION,
             "output#3#50@" + ing.FRAME_INDEX_CONVENTION],
        )

    def test_different_frame_indices_and_different_pts_accepted(self):
        graph = self.graph()
        graph["frame_mappings"].append(
            self.clone_mapping(
                graph, "mapping-2", output_frame_index=50, output_pts=150150
            )
        )
        ing.validate_manifest(graph)

    def test_timestamp_only_mapping_is_ambiguous_never_contradictory(self):
        graph = self.graph()
        mapping = graph["frame_mappings"][0]
        # A timestamp-only mapping with a DIFFERENT instant than the identified
        # frame stays ambiguous: timestamps alone never identify a frame.
        clone = self.clone_mapping(
            graph,
            "mapping-2",
            output_frame_index=None,
            output_frame_index_convention=None,
            output_pts=999999,
            output_timestamp="111111/10000",
        )
        graph["frame_mappings"].append(clone)
        ing.validate_manifest(graph)
        self.assertEqual(mapping["status"], ing.UNCONFIRMED)
        self.assertEqual(clone["status"], ing.UNCONFIRMED)
        report = ing.reconcile_output_endpoints(graph)
        self.assertEqual(report["ambiguous"], ["mapping-2"])
        self.assertEqual(report["contradictions"], [])

    def test_incomplete_output_endpoint_is_incomplete_not_contradictory(self):
        for missing, classification in (
            ("output_stream_index", "incomplete"),
            # Endpoint identity stays complete here, but only a timestamp
            # remains: a timestamp-only mapping is ambiguous, never contradictory.
            ("output_frame_index", "ambiguous"),
        ):
            with self.subTest(missing=missing, classification=classification):
                graph = self.graph()
                changes = {missing: None}
                if missing == "output_frame_index":
                    changes["output_frame_index_convention"] = None
                graph["frame_mappings"].append(
                    self.clone_mapping(graph, "mapping-2", **changes)
                )
                ing.validate_manifest(graph)
                report = ing.reconcile_output_endpoints(graph)
                self.assertIn("mapping-2", report[classification])
                self.assertEqual(report["contradictions"], [])

    def test_distinct_source_endpoints_sharing_output_frame_accepted(self):
        graph = self.graph()
        # A different source stream index is a different source endpoint; the
        # interval anchor binds only the first mapping, so the clone is unlinked.
        graph["frame_mappings"].append(
            self.clone_mapping(graph, "mapping-2", source_stream_index=1,
                               interval_id=None)
        )
        ing.validate_manifest(graph)
        self.assertEqual(
            [m["status"] for m in graph["frame_mappings"]], [ing.UNCONFIRMED] * 2
        )

    def test_reconciliation_never_promotes_or_mutates_sealed_records(self):
        graph = self.graph()
        before = copy.deepcopy(graph["frame_mappings"])
        graph["frame_mappings"].append(
            self.clone_mapping(graph, "mapping-2", output_pts=49049,
                               output_time_base="1/30000")
        )
        ing.validate_manifest(graph)
        self.assertEqual(graph["frame_mappings"][0], before[0])
        self.assertEqual(
            [m["status"] for m in graph["frame_mappings"]], [ing.UNCONFIRMED] * 2
        )
        self.assertEqual(
            [m["record_sha256"] for m in graph["frame_mappings"]],
            [before[0]["record_sha256"], graph["frame_mappings"][1]["record_sha256"]],
        )

    def test_unknown_mapping_requires_exact_status_and_nonblank_reason(self):
        for key, value in (
            ("status", "UNCONFIRMED"),
            ("reason", ""),
            ("reason", " \n\t"),
        ):
            with self.subTest(key=key, value=value):
                manifest = self.manifest()
                mapping = manifest["frame_mappings"][0]
                mapping[key] = value
                reseal(mapping)
                self.assert_invalid(manifest)
        manifest = self.manifest()
        del manifest["frame_mappings"][0]["reason"]
        self.assert_invalid(manifest)

    def test_schema_rejects_types_versions_hashes_statuses_and_extra_fields(self):
        for mutation in (
            "version",
            "hash",
            "asset-status",
            "stream-type",
            "stream-status",
            "extra",
            "date",
            "nan",
        ):
            with self.subTest(mutation=mutation):
                manifest = self.manifest()
                if mutation == "version":
                    manifest["schema_version"] = "1.2.3"
                elif mutation == "hash":
                    manifest["assets"][0]["sha256"] = "not a hash"
                elif mutation == "asset-status":
                    manifest["assets"][0]["hash_status"] = "METADATA_REPORTED"
                elif mutation in ("stream-type", "stream-status"):
                    record = manifest["metadata_records"][0]
                    stream = record["normalized"]["streams"][0]
                    stream["width" if mutation == "stream-type" else "status"] = (
                        "1920" if mutation == "stream-type" else "VERIFIED"
                    )
                    reseal(record)
                elif mutation == "extra":
                    manifest["confidence"] = 0.9
                elif mutation == "date":
                    manifest["created_utc"] = "2026-02-30T00:00:00Z"
                else:
                    manifest["uncertainties"] = [
                        {
                            "id": "uncertainty",
                            "subject_ids": [],
                            "status": "UNRESOLVED",
                            "reason": "Synthetic",
                            "raw_measurements": {"bad": float("nan")},
                        }
                    ]
                self.assert_invalid(manifest)

    def test_every_single_asset_seal_rejects_asset_sha_replacement(self):
        replacement = hashlib.sha256(b"different declared asset bytes").hexdigest()
        for kind in (
            "ffprobe",
            "selected_pts",
            "frame_count",
            "interval",
            "frame_mapping",
        ):
            with self.subTest(kind=kind):
                manifest, target = self.identity_manifest(kind)
                seal = target["record_sha256"]
                manifest["assets"][0]["sha256"] = replacement
                if kind == "frame_count":
                    # Rebind the independent PTS and interval records so this case
                    # specifically reaches the unchanged count evidence's snapshot.
                    pts = manifest["metadata_records"][0]
                    pts["asset_sha256"] = replacement
                    reseal(pts)
                    manifest["intervals"][0]["asset_sha256"] = replacement
                    reseal(manifest["intervals"][0])
                self.assertEqual(target["record_sha256"], seal)
                self.assertEqual(ing.canonical_record_sha256(target), seal)
                self.assert_invalid(manifest, "SHA256 snapshot mismatch")

    def test_probe_pts_and_count_seals_reject_tool_sha_replacement(self):
        for kind in ("ffprobe", "selected_pts", "frame_count"):
            with self.subTest(kind=kind):
                manifest, target = self.identity_manifest(kind)
                seal = target["record_sha256"]
                self.assertEqual(target["tool_sha256"], manifest["tools"][0]["sha256"])
                manifest["tools"][0]["sha256"] = hashlib.sha256(
                    b"different declared executable"
                ).hexdigest()
                self.assertEqual(target["record_sha256"], seal)
                self.assert_invalid(manifest, "tool SHA256 snapshot mismatch")
        manifest, target = self.identity_manifest("selected_pts")
        original_tool = copy.deepcopy(manifest["tools"][0])
        manifest["tools"][0].update(
            sha256=None,
            status="UNKNOWN",
            path=None,
            version=None,
            version_stdout=None,
            reason="Unknown historical executable",
        )
        target["tool_sha256"] = None
        reseal(target)
        ing.validate_manifest(manifest)
        manifest["tools"][0] = original_tool
        self.assert_invalid(manifest, "tool SHA256 snapshot mismatch")
        target["tool_id"] = None
        target["tool_sha256"] = original_tool["sha256"]
        reseal(target)
        self.assert_invalid(manifest, "tool SHA256 snapshot mismatch")

    def test_mapping_and_correspondence_seals_bind_each_endpoint_hash(self):
        replacement = hashlib.sha256(b"different declared endpoint bytes").hexdigest()
        for kind in ("frame_mapping", "frame_correspondence"):
            for asset_index in range(4):
                with self.subTest(kind=kind, asset_index=asset_index):
                    graph = self.graph(established=True)
                    if kind == "frame_correspondence":
                        target = next(
                            record
                            for record in graph["metadata_records"]
                            if record["kind"] == kind
                        )
                        graph["frame_mappings"] = []
                    else:
                        graph["metadata_records"] = [
                            record
                            for record in graph["metadata_records"]
                            if record["kind"] != "frame_correspondence"
                        ]
                        target = graph["frame_mappings"][0]
                        target.update(status=ing.UNCONFIRMED, evidence_refs=[])
                        reseal(target)
                    ing.validate_manifest(graph)
                    seal = target["record_sha256"]
                    asset = graph["assets"][asset_index]
                    asset["sha256"] = replacement
                    for stage in graph["stages"]:
                        for link in stage["inputs"] + stage["outputs"]:
                            if link["asset_id"] == asset["id"]:
                                link["sha256"] = replacement
                    if asset["id"] == "source":
                        graph["metadata_records"][0]["asset_sha256"] = replacement
                        reseal(graph["metadata_records"][0])
                        graph["intervals"][0]["asset_sha256"] = replacement
                        reseal(graph["intervals"][0])
                    self.assertEqual(target["record_sha256"], seal)
                    self.assert_invalid(graph, "SHA256 snapshot mismatch")

    def test_unknown_hash_snapshots_remain_explicit_and_unconfirmed(self):
        graph = self.graph()
        mapping = graph["frame_mappings"][0]
        proof = ing.make_correspondence_evidence(
            "unknown-attestation",
            mapping,
            method="MANUAL_FRAME_ATTESTATION",
            raw_measurements={"claim": "synthetic, unverified"},
            reason="Unknown historical byte identities, not proof of actual bytes",
        )
        graph["metadata_records"].append(proof)
        mapping["evidence_refs"] = [proof["id"]]
        reseal(mapping)
        ing.validate_manifest(graph)
        for endpoint in ("source", "extracted", "render_input", "output"):
            self.assertIn(endpoint + "_asset_sha256", proof)
            self.assertIsNone(proof[endpoint + "_asset_sha256"])
        self.assertEqual(mapping["status"], ing.UNCONFIRMED)
        mapping["status"] = "ESTABLISHED"
        reseal(mapping)
        self.assert_invalid(graph)
        manifest, target = self.identity_manifest("frame_mapping")
        target["output_asset_sha256"] = "a" * 64  # No output asset is present.
        reseal(target)
        self.assert_invalid(manifest, "SHA256 snapshot mismatch")

    def test_count_scope_rejects_resealed_interval_boundary_or_anchor_changes(self):
        for field in (
            "requested-start",
            "requested-duration",
            "native-pts",
            "time-base",
            "stream",
        ):
            with self.subTest(field=field):
                graph = self.with_count("VERIFIED")
                interval = graph["intervals"][0]
                count = graph["metadata_records"][-1]
                original_scope = copy.deepcopy(count["interval_spec"])
                seal = count["record_sha256"]
                if field == "requested-duration":
                    self.assertEqual(interval["requested"]["duration"], "1")
                    interval["requested"]["duration"] = "999"
                elif field == "requested-start":
                    interval["requested"]["seek_timestamp"] = "99"
                else:
                    if field == "native-pts":
                        interval["selected"]["native_pts"] += 1
                    elif field == "time-base":
                        interval["selected"]["time_base"] = "2/180000"
                    else:
                        interval["selected"]["stream_index"] = 2
                    interval["selected"]["timestamp"] = ing.pts_to_timestamp(
                        interval["selected"]["native_pts"],
                        interval["selected"]["time_base"],
                    )
                    pts = graph["metadata_records"][0]
                    pts.update(
                        {
                            key: interval["selected"][key]
                            for key in (
                                "stream_index",
                                "native_pts",
                                "time_base",
                                "timestamp",
                            )
                        }
                    )
                    reseal(pts)
                reseal(interval)
                self.assertEqual(count["interval_spec"], original_scope)
                self.assertEqual(count["record_sha256"], seal)
                self.assert_invalid(graph, "interval scope mismatch")

    def test_count_scope_hash_and_snapshot_are_both_validated(self):
        for update_scope_hash in (False, True):
            with self.subTest(update_scope_hash=update_scope_hash):
                graph = self.with_count("VERIFIED")
                count = graph["metadata_records"][-1]
                count["interval_spec"]["requested"]["duration"] = "999"
                if update_scope_hash:
                    count["interval_spec_sha256"] = ing.canonical_record_sha256(
                        count["interval_spec"]
                    )
                reseal(count)
                self.assert_invalid(
                    graph,
                    "interval scope mismatch"
                    if update_scope_hash
                    else "interval spec digest mismatch",
                )

    def test_interval_spec_excludes_count_and_evidence_backrefs(self):
        graph = self.with_count("VERIFIED")
        interval = graph["intervals"][0]
        scope = ing.interval_spec(interval)
        self.assertEqual(scope, graph["metadata_records"][-1]["interval_spec"])
        self.assertEqual(
            set(scope["selected"]),
            {"stream_index", "native_pts", "time_base", "timestamp", "method"},
        )
        for key, value in (
            ("frame_count", 999),
            ("count_status", "UNKNOWN"),
            ("counting_method", None),
            ("count_evidence_refs", ["other"]),
            ("evidence_refs", ["other"]),
        ):
            changed = copy.deepcopy(interval)
            changed["selected"][key] = value
            changed["record_sha256"] = "f" * 64
            self.assertEqual(ing.interval_spec(changed), scope)
        alternate = copy.deepcopy(graph["metadata_records"][0])
        alternate["id"] = "alternate-pts"
        reseal(alternate)
        graph["metadata_records"].append(alternate)
        interval["selected"]["evidence_refs"] = ["alternate-pts"]
        reseal(interval)
        ing.validate_manifest(graph)

    def test_hash_snapshot_and_count_scope_fields_are_required_and_typed(self):
        for kind in (
            "ffprobe",
            "selected_pts",
            "frame_count",
            "interval",
            "frame_mapping",
        ):
            for bad in ("missing", "bad-type"):
                with self.subTest(kind=kind, bad=bad):
                    manifest, target = self.identity_manifest(kind)
                    field = (
                        "source_asset_sha256"
                        if kind == "frame_mapping"
                        else "asset_sha256"
                    )
                    if bad == "missing":
                        del target[field]
                    else:
                        target[field] = 123
                    reseal(target)
                    self.assert_invalid(manifest, "schema validation")
        for kind in ("ffprobe", "selected_pts", "frame_count"):
            manifest, target = self.identity_manifest(kind)
            del target["tool_sha256"]
            reseal(target)
            self.assert_invalid(manifest, "schema validation")
        for field in ("interval_spec", "interval_spec_sha256"):
            graph = self.with_count("VERIFIED")
            del graph["metadata_records"][-1][field]
            reseal(graph["metadata_records"][-1])
            self.assert_invalid(graph, "schema validation")

    def test_record_tampering_and_raw_normalization_disagreement(self):
        manifest = self.manifest()
        manifest["frame_mappings"][0]["reason"] = "Changed without resealing"
        self.assert_invalid(manifest, "digest mismatch")
        for field in ("stdout_json", "parsed_metadata", "normalized"):
            with self.subTest(field=field):
                manifest = self.manifest()
                record = manifest["metadata_records"][0]
                if field == "stdout_json":
                    parsed = json.loads(record[field])
                    parsed["format"]["duration"] = "999.000"
                    record[field] = json.dumps(parsed)
                elif field == "parsed_metadata":
                    record[field]["format"]["duration"] = "999.000"
                else:
                    record[field]["streams"][0]["nb_frames"] = "999"
                reseal(record)
                self.assert_invalid(manifest)

    def test_schema_itself_checked_and_external_refs_denied_without_fetch(self):
        manifest = self.manifest()
        for ref in (
            "https://invalid.test/schema.json",
            "file:///tmp/schema.json",
            "urn:external:schema",
        ):
            with self.subTest(ref=ref):
                schema = ing.load_schema()
                schema["$defs"]["asset"]["$ref"] = ref
                with patch(
                    "urllib.request.urlopen",
                    side_effect=AssertionError("network forbidden"),
                ) as network:
                    with self.assertRaisesRegex(
                        ing.ProvenanceValidationError, "external schema"
                    ):
                        ing.validate_manifest(manifest, schema=schema)
                    network.assert_not_called()
        schema = ing.load_schema()
        schema["type"] = "invalid-type"
        with self.assertRaisesRegex(ing.ProvenanceValidationError, "schema validation"):
            ing.validate_manifest(manifest, schema=schema)

    def test_configs_tools_uncertainties_and_global_duplicate_ids(self):
        graph = self.graph()
        graph["configs"] = [
            {
                "id": "config",
                "values": {},
                "status": "UNKNOWN",
                "reason": "Not supplied",
            }
        ]
        graph["tools"] = [
            {
                "id": "tool",
                "name": "historical tool",
                "path": None,
                "sha256": None,
                "version": None,
                "version_stdout": None,
                "status": "UNKNOWN",
                "reason": "Not supplied",
            }
        ]
        graph["stages"][0]["config_ids"] = ["config"]
        graph["stages"][0]["tool_ids"] = ["tool"]
        graph["uncertainties"] = [
            {
                "id": "uncertainty",
                "subject_ids": ["mapping", "source"],
                "status": "UNRESOLVED",
                "reason": "Historical evidence missing",
                "raw_measurements": {"delta": "1/90000"},
            }
        ]
        ing.validate_manifest(graph)
        graph["uncertainties"][0]["subject_ids"] = ["absent"]
        self.assert_invalid(graph)
        graph["uncertainties"][0]["subject_ids"] = []
        graph["configs"][0]["id"] = "source"
        self.assert_invalid(graph, "unique")

    def test_cli_stdout_and_exclusive_new_output(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        args = [
            str(self.media),
            "--ffprobe",
            str(self.tool),
            "--requested-start",
            "12.500",
            "--requested-duration",
            "3/2",
            "--expected-sha256",
            f"{self.media}={ing.sha256_file(self.media)}",
        ]
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            self.assertEqual(ing.main(args), 0, stderr.getvalue())
        manifest = json.loads(stdout.getvalue())
        ing.validate_manifest(manifest)
        self.assertEqual(manifest["intervals"][0]["selected"]["method"], "UNSELECTED")
        target = self.root / "new.json"
        with contextlib.redirect_stderr(stderr):
            self.assertEqual(
                ing.main(args + ["--output", str(target)]), 0, stderr.getvalue()
            )
        original = target.read_bytes()
        for output in (target, self.media):
            with self.subTest(output=output), contextlib.redirect_stderr(stderr):
                self.assertEqual(ing.main(args + ["--output", str(output)]), 1)
        self.assertEqual(target.read_bytes(), original)
        with patch(
            "builtins.open", side_effect=FileExistsError("raced output creation")
        ) as output_open:
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(
                    ing.main(args + ["--output", str(self.root / "raced.json")]), 1
                )
            output_open.assert_called_once_with(
                str(self.root / "raced.json"), "x", encoding="utf-8", newline="\n"
            )

    def test_cli_multiple_inputs_are_unlinked_and_no_partial_output_on_failure(self):
        second = self.root / "second.wav"
        second.write_bytes(b"second synthetic input")
        original = self.fake_run

        def probe(command, **kwargs):
            if command[-1] == str(second.resolve()):
                command = [*command[:-1], str(self.media.resolve())]
            return original(command, **kwargs)

        self.run.side_effect = probe
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            self.assertEqual(
                ing.main([str(self.media), str(second), "--ffprobe", str(self.tool)]), 0
            )
        manifest = json.loads(stdout.getvalue())
        self.assertEqual(len(manifest["assets"]), 2)
        self.assertEqual(len(manifest["tools"]), 1)
        self.assertTrue(all(asset["parent_ids"] == [] for asset in manifest["assets"]))
        self.assertEqual(manifest["stages"], [])
        self.assertTrue(
            all(
                mapping["status"] == ing.UNCONFIRMED
                for mapping in manifest["frame_mappings"]
            )
        )
        target = self.root / "never-created.json"
        self.run.side_effect = subprocess.TimeoutExpired("ffprobe", 1)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(ing.main([str(self.media), "--output", str(target)]), 1)
        self.assertFalse(target.exists())


class StrictIntegerTests(unittest.TestCase):
    """F5: type(value) is int everywhere; 0.0/1.0/True/False are rejected.

    JSON Schema Draft 2020-12 treats zero-fraction floats as integers and the
    JSON data model does not preserve lexical distinctions, so enforcement is
    deliberately Python-side at both maker and graph-validator boundaries.
    """

    # None is legal for optional fields; required fields additionally reject it.
    BAD = (0.0, 1.0, True, False, 1.5, "1")

    def assert_maker_rejects(self, maker, name, values=BAD):
        for value in values:
            with self.subTest(name=name, value=value), self.assertRaises(
                ing.IngestionError
            ):
                maker(**{name: value})

    def test_pts_evidence_maker_rejects_floats_bools_and_none(self):
        def maker(**overrides):
            arguments = {"stream_index": 0, "native_pts": 5}
            arguments.update(overrides)
            return ing.make_pts_evidence(
                "pts",
                "asset",
                asset_sha256=None,
                time_base="1/90000",
                raw_measurements={},
                reason="Synthetic",
                **arguments,
            )

        for name in ("stream_index", "native_pts"):
            self.assert_maker_rejects(maker, name, self.BAD + (None,))

    def test_frame_count_maker_rejects_floats_bools_and_none(self):
        interval = ing.make_interval(
            "interval", "asset", asset_sha256=None, requested_duration="1"
        )

        def maker(**overrides):
            arguments = {"stream_index": 0, "frame_count": 3}
            arguments.update(overrides)
            return ing.make_frame_count_evidence(
                "count",
                "asset",
                asset_sha256=None,
                interval=interval,
                counting_method="METADATA_FIELD",
                status=ing.METADATA_REPORTED,
                raw_measurements={},
                reason="Synthetic",
                **arguments,
            )

        for name in ("stream_index", "frame_count"):
            self.assert_maker_rejects(maker, name, self.BAD + (None,))

    def test_interval_maker_rejects_floats_and_bools(self):
        # Interval fields are optional: None stays legal, floats/bools do not.
        def maker(**overrides):
            return ing.make_interval(
                "interval", "asset", asset_sha256=None, requested_duration="1",
                **overrides,
            )

        for name in ("stream_index", "native_pts", "frame_count"):
            self.assert_maker_rejects(maker, name)

    def test_mapping_maker_rejects_floats_bools_and_negative_indices(self):
        # Mapping endpoint fields are optional: None stays legal.
        for endpoint in ("source", "render_input", "output"):
            for suffix, minimum in (
                ("_stream_index", 0),
                ("_frame_index", 0),
                ("_pts", None),
            ):
                name = endpoint + suffix
                self.assert_maker_rejects(
                    lambda **kw: ing.make_frame_mapping(
                        "mapping", **UNKNOWN_MAPPING_HASHES, **kw
                    ),
                    name,
                )
                for value in (-1, -1001):
                    with self.subTest(name=name, value=value):
                        arguments = {name: value}
                        if minimum is None:
                            # Negative PTS stays legal when its time base matches.
                            arguments[endpoint + "_time_base"] = "1/90000"
                            ing.make_frame_mapping(
                                "mapping", **UNKNOWN_MAPPING_HASHES, **arguments
                            )
                        else:
                            with self.assertRaises(ing.IngestionError):
                                ing.make_frame_mapping(
                                    "mapping", **UNKNOWN_MAPPING_HASHES, **arguments
                                )
        # Valid native integers, including negative PTS, remain accepted.
        mapping = ing.make_frame_mapping(
            "mapping",
            **UNKNOWN_MAPPING_HASHES,
            source_stream_index=0,
            source_frame_index=7,
            source_pts=-3,
            source_time_base="2/60000",
            output_stream_index=1,
            output_frame_index=0,
            output_pts=0,
            output_time_base="1/90000",
        )
        self.assertEqual(mapping["source_pts"], -3)

    def test_graph_validator_rejects_floats_and_bools_for_every_field(self):
        def manifest():
            endpoints = ("source", "render_input", "output")
            return {
                "assets": [{"id": "a", "size_bytes": None}],
                "metadata_records": [],
                "intervals": [
                    {
                        "id": "i",
                        "selected": {
                            "stream_index": None,
                            "native_pts": None,
                            "frame_count": None,
                        },
                    }
                ],
                "frame_mappings": [
                    {
                        "id": "m",
                        **{
                            f"{endpoint}{suffix}": None
                            for endpoint in endpoints
                            for suffix in ("_stream_index", "_frame_index", "_pts")
                        },
                    }
                ],
            }

        cases = [("assets", "size_bytes", None)]
        cases += [
            ("intervals", field, "selected") for field in
            ("stream_index", "native_pts", "frame_count")
        ]
        cases += [
            ("frame_mappings", f"{endpoint}{suffix}", None)
            for endpoint in ("source", "render_input", "output")
            for suffix in ("_stream_index", "_frame_index", "_pts")
        ]
        for group, field, container in cases:
            for value in (0.0, 1.0, True, False, 1.5):
                with (
                    self.subTest(group=group, field=field, value=value),
                    self.assertRaises(ing.ProvenanceValidationError),
                ):
                    document = manifest()
                    holder = document[group][0]
                    if container is not None:
                        holder = holder[container]
                    holder[field] = value
                    ing._validate_strict_integers(document)
        document = manifest()
        ing._validate_strict_integers(document)  # All-null baseline is accepted.

    def test_normalize_metadata_rejects_float_and_bool_stream_integers(self):
        for field in ("start_pts", "duration_ts", "index", "channels"):
            for value in (0.0, True):
                with (
                    self.subTest(field=field, value=value),
                    self.assertRaises(ing.ProbeError),
                ):
                    ing.normalize_metadata({"streams": [{field: value}]})
        ing.normalize_metadata({"streams": [{"start_pts": 0, "duration_ts": -5}]})

    def test_strict_validation_precedes_reconciliation_grouping(self):
        # True == 1 would otherwise collide with integer frame 1 in F4 groups.
        document = {
            "assets": [],
            "metadata_records": [],
            "intervals": [],
            "frame_mappings": [
                {
                    "id": "m",
                    **{
                        f"{endpoint}{suffix}": None
                        for endpoint in ("source", "render_input", "output")
                        for suffix in ("_stream_index", "_frame_index", "_pts")
                    },
                }
            ],
        }
        document["frame_mappings"][0]["output_frame_index"] = True
        with self.assertRaisesRegex(
            ing.ProvenanceValidationError, "output_frame_index must be an integer"
        ):
            ing._validate_strict_integers(document)


if __name__ == "__main__":
    unittest.main()
