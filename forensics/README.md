# Phase 2: metadata-only ingestion

Target runtime: **CPython 3.12**. Standard library plus the exact hash-pinned closure
in the project's `requirements-forensics.lock` (`jsonschema==4.23.0`,
`referencing==0.36.2`, and their locked dependencies). Install from that lock using
the offline environment workflow, not unbounded or `>=` requirements.
No raster extraction, explicit frame decoding/selection, independent counting,
rendering, or network requests. FFprobe may internally inspect/decode packets during
stream discovery; this API requests only container/stream metadata. Only the CLI's explicitly requested **new** JSON output is written.
The caller supplies a trusted local ffprobe executable. Running arbitrary executable
code is not sandboxed by this package. Probes use `shell=False`, closed stdin, finite
per-process timeout, `-protocol_whitelist file`, and
`-format_whitelist mov,matroska,webm,wav`. Live ingestion accepts only resolved
existing regular `.mp4`, `.webm`, `.wav` files (case-insensitive), never top-level
URLs/options/devices or UNC paths. The reported `format_name`, when present, must
contain only MOV/MP4-family, Matroska/WebM or WAV aliases; missing metadata stays null.
The normalizer can still preserve historical metadata for other formats.

This is a **trusted, self-contained local-source foundation, not an adversarial-media
sandbox**. The demuxer whitelist excludes concat, playlists and image sequences,
but `file` is not OS isolation: relative references, mapped/network-backed file
paths and filesystem access are not confined by it. Hashes cover listed files only,
not unseen child dependencies. MOV external-reference loading relies on standard
FFmpeg's default `enable_drefs=0` (confirmed by installed FFprobe 9.0.2 demuxer help);
the wrapper does not blindly apply MOV-private `-enable_drefs` options to WAV/WebM
or assume every build accepts them. Confirm the trusted build/defaults before relying on this behavior. Whitelists alone do not prove
self-containment or block every possible OS-level network/share access.

## CLI

```sh
python -m forensics.ingestion input.mp4 --ffprobe /path/to/ffprobe
python -m forensics.ingestion input.mp4 other.mp4 --ffprobe /path/to/ffprobe --output new.json
python -m forensics.ingestion input.mp4 --expected-sha256 input.mp4=FULL_64_HEX_SHA256 --requested-start 12.500 --requested-duration 3/2
```

Default output is stdout (`--output -`). File output uses exclusive creation and
refuses existing paths, inputs, and symlinks to existing files. No parent directories
are created. Each input remains unlinked to the others, with its own explicit
unconfirmed mapping. Requested intervals do **not** select frames.
`--timeout` defaults to 30 seconds for **each** of the version and metadata calls.
Errors are nonzero with a diagnostic on stderr, never substituted metadata.

## API

```python
from forensics.ingestion import (
    ingest_media, build_manifest, make_frame_mapping, make_interval,
    make_pts_evidence, make_frame_count_evidence, pts_to_timestamp, validate_manifest,
)

# This is the complete metadata-only real-probe assembly; no frame is selected.
result = ingest_media("input.mp4", ffprobe="/path/to/ffprobe", asset_id="source-1")
asset = result["asset"]
request = make_interval(
    "request-1", asset["id"], asset_sha256=asset["sha256"],
    requested_start="12.500", requested_duration="1",
)
mapping = make_frame_mapping(
    "mapping-1", source_asset_id=asset["id"], source_asset_sha256=asset["sha256"],
    extracted_asset_sha256=None, render_input_asset_sha256=None, output_asset_sha256=None,
    interval_id=request["id"],
)
manifest = build_manifest(
    manifest_id="audit-1", assets=[asset], tools=[result["tool"]],
    metadata_records=[result["metadata_record"]], intervals=[request], frame_mappings=[mapping],
)
validate_manifest(manifest)
assert pts_to_timestamp(1001, "1/30000") == "1001/30000"
```

Optional **caller-supplied** evidence example (illustrative native values/count,
not collected by the ingestion call above; supply actual evidence before using):

```python
pts = make_pts_evidence(
    "pts-1", asset["id"], asset_sha256=asset["sha256"],
    stream_index=0, native_pts=1126125, time_base="1/90000",
    tool_id=None, tool_sha256=None,  # Explicitly unidentified evidence-producing tool.
    raw_measurements={"frame": {"stream_index": 0, "pts": 1126125}},
    reason="Supplied native PTS report; not the requested seek timestamp.",
)
selected = make_interval(
    "selected-1", asset["id"], asset_sha256=asset["sha256"], requested_start="12.500",
    requested_duration="1", stream_index=0, native_pts=1126125, time_base="1/90000",
    evidence_refs=(pts["id"],), frame_count=3, count_status="METADATA_REPORTED",
    counting_method="METADATA_FIELD", count_evidence_refs=("count-1",),
)
count = make_frame_count_evidence(
    "count-1", asset["id"], asset_sha256=asset["sha256"], interval=selected,
    stream_index=0, frame_count=3, status="METADATA_REPORTED", counting_method="METADATA_FIELD",
    tool_id=None, tool_sha256=None,
    raw_measurements={"reported_interval_frame_count": 3}, reason="Supplied interval count report.",
)
selected_manifest = build_manifest(
    manifest_id="supplied-evidence", assets=[asset], tools=[result["tool"]],
    metadata_records=[result["metadata_record"], pts, count], intervals=[selected],
)
# If a known tool actually produced supplied evidence, use its actual tool_id and
# tool_sha256 and include that tool record. Never infer its identity from this probe.
```

- Every sealed asset reference includes its declared SHA256 snapshot: metadata and
  interval `asset_sha256`, and mapping/correspondence `source_asset_sha256`,
  `extracted_asset_sha256`, `render_input_asset_sha256`, `output_asset_sha256`.
  These maker arguments are **required**, with explicit `None` only for an unknown
  hash or absent mapping endpoint. The values must match referenced asset records;
  changing an asset hash cannot silently rebind old evidence. For a full graph pass
  each actual asset's `sha256`, not the source SHA copied to other endpoints.
  Probe/PTS/count records also seal `tool_sha256`, which must match the referenced
  tool's SHA (or be null for an unknown/unidentified tool). `ingest_media` captures
  known asset/tool snapshots automatically. External snapshots are declarations,
  not independent verification of the supplied hash or attestation.
- `sha256_file(path, expected_sha256=...)` streams the **whole file**, read-only.
  `ingest_media` compares file identity/size/mtime/ctime before hashing and after
  probing, also checking the open descriptor during hashing and the executable.
  An optional baseline expected SHA detects disagreement with a prior byte snapshot.
  Stat checks cannot defeat an adversary able to modify bytes and restore every
  observed stat field. For hostile writers, use an externally locked/immutable snapshot.
- Exact ffprobe stdout is UTF-8 decoded **without newline translation**, alongside
  parsed JSON and normalized metadata. Duplicate keys/non-finite JSON are errors.
  Original metadata strings (including `N/A`) are retained. Missing fields are `None`;
  native ffprobe integer fields (index, dimensions, PTS, channels) remain integers.
  Rates/time bases have separate reduced `*_exact` rational fields. Unknown original
  JSON fields remain available in `parsed_metadata` and `stdout_json`.
- `parse_seconds` accepts signed integer/decimal/rational **seconds** (`12`, `12.500`,
  `-1/2`), not HH:MM:SS or exponent syntax. Duration must be positive. Time bases
  require positive integer numerator **and** denominator. Frame-rate `0/0` is unknown
  (`*_exact=None`), not zero FPS. No float timestamp arithmetic is used.
- `nb_frames`, `nb_read_frames`, and `nb_read_packets` are always
  `METADATA_REPORTED`; `count_method=NOT_INDEPENDENTLY_COUNTED`. This probe does not
  request counting flags. Byte hashes alone are `VERIFIED`, not frame correspondence.
- `interval.selected.frame_count` defaults to `None`, **not zero**, with
  `count_status=UNKNOWN`, `counting_method=None`, `count_evidence_refs=[]`.
  A supplied count requires matching typed `make_frame_count_evidence(...)` records
  for that exact interval, asset and stream. `METADATA_REPORTED` uses
  `counting_method=METADATA_FIELD`; `VERIFIED` uses
  `EXTERNAL_DECODED_PRESENTATION_COUNT`. These are caller-supplied external claims:
  this package never performs counting or promotes a metadata count to verified.
  Verified counts do not establish source-frame correspondence. The interval's
  separate `source_mapping_status` defaults to the exact unconfirmed string below;
  `ESTABLISHED` requires a linked, validated `ESTABLISHED` frame mapping.
- `make_frame_count_evidence` now requires `interval=the_interval_record`, not just
  an ID. It seals a copied `interval_spec` plus `interval_spec_sha256`: canonical
  JSON of interval ID, asset ID/SHA, original requested seek/duration strings, and
  selected stream/native PTS/time base/exact timestamp/method. `interval_spec()`
  exposes this projection. Counts, evidence/backrefs, mapping/status annotations
  and record hashes are excluded, avoiding digest cycles. Validation checks both
  the spec digest and exact equality to the referenced interval projection. Editing
  a requested duration or anchor and resealing only the interval invalidates old
  counts. No selected end/duration is invented: requested boundaries remain requests,
  and external count claims cover only the explicitly declared scope.

## Supplying historical graphs

`make_unknown_asset(id, roles=(...), availability="HISTORICAL", reason=...)`
records a historical, external, or missing asset with `sha256=None` and
`hash_status=UNKNOWN`. No file access or fabricated command occurs. Asset roles are
`source`, `extracted_frame`, `intermediate`, `render_input`, `final_output`, `other`;
multiple roles are allowed. Set each derived asset's `parent_ids` explicitly.

`make_stage(id, kind=..., inputs=[asset], outputs=[asset], reason=...)` records
supplied history; it **executes nothing**. Kinds are `extraction`, `transform`,
`render`, `other`. Links snapshot roles and hashes (including unknown `None`).
All inputs must be parents of every output. `interval_ids=()` defaults to no links;
each supplied interval must exist and its asset must be a stage input.
Commands/transforms may be `None`;
unknown history defaults to `status=UNKNOWN`, with an explicit reason. Supply
`tool_ids`/`config_ids` for known records. Tools carry path, SHA, version and raw
version stdout, or `status=UNKNOWN`, null unknown fields and a reason. Configs carry
`id`, `values` (object), `status` (`RECORDED`/`UNKNOWN`), `reason`.

`make_frame_mapping` keeps source, render-input, and output stream/frame/native PTS,
time base and exact rational timestamp **independent**, alongside extracted asset
and extraction identity. Fields are `source_*`, `render_input_*`, `output_*`;
`*_pts` always means native integer PTS. Each `*_timestamp` is derived only from
that endpoint's own PTS and time base, never copied from another endpoint.
All may remain null when unknown. Equal PTS does not imply frame identity.

Each known `*_frame_index` requires an explicitly supplied
`*_frame_index_convention="ZERO_BASED_DECODED_PRESENTATION_INDEX"`: ordinal in that
endpoint stream's decoded presentation order, not packet/decode order. If that
ordinal or its convention is unknown, leave **both null**. Makers do not infer a
convention from an integer, a filename, a PTS, a frame rate, or a frame count.

Optional `interval_id` identifies the **selected source anchor**, not an inferred
window of frames based on the requested duration. It must reference an interval
on the source asset; known source stream/PTS/time base must match its selected
anchor. When an extraction stage is also supplied, that stage must list the same
interval in `interval_ids`, and the interval must have selected native PTS evidence.
Omit/null this link for unknown history; no interval or relationship is invented.

The default mapping status
is exactly `UNCONFIRMED — SOURCE FRAME CORRESPONDENCE NOT ESTABLISHED`, with a
nonblank reason. Equal counts, timestamps, or byte hashes are not correspondence
proof. To record externally established correspondence, supply every coordinate
to `make_frame_mapping`, with `status="ESTABLISHED"` and `evidence_refs=("proof-1",)`.
Create matching `make_correspondence_evidence("proof-1", mapping, method=...,
raw_measurements={...}, reason=...)`; pass both records to the manifest builder.
`ESTABLISHED` additionally requires all coordinates, explicit conventions and
known SHA256 values with `hash_status=VERIFIED` for source, extracted frame,
render input and output assets. Evidence must match every coordinate and the
optional interval link. No equal-PTS or equal-count inference is made.
Do not mutate sealed records. The caller must supply genuine source-frame trace
evidence; validation is structural, **not verification of an external claim's truth**.
An unavailable real render-input chain remains unconfirmed; complete synthetic
test graphs are not evidence for that chain.
Evidence methods: `SOURCE_FRAME_TRACE`, `EXTRACTION_TRACE`, `MANUAL_FRAME_ATTESTATION`.
Raw evidence and uncertainty reasons are preserved, never reduced to confidence.
Uncertainties have `id`, `subject_ids`, `status` (`UNRESOLVED`/`RESOLVED`), `reason`,
`raw_measurements` (object). Consult the shipped schema for all required fields.

Schema version is **1.0.0** (independent of project version). Validation checks the
Draft 2020-12 schema itself, formats, local-only refs using an empty `Registry()`,
globally unique IDs, typed references/roles, acyclic asset lineage, stage hash/role
snapshots, native PTS conversions and evidence consistency. No actual source-frame
confirmation is required for a metadata-only manifest.

Schema version remains **1.0.0**, not yet released; older draft records must be
rebuilt with explicit hash snapshots and count scope where applicable.

Metadata records, intervals and frame mappings have `record_sha256`: SHA256 over
UTF-8 `json.dumps(record_without_top_level_record_sha256, sort_keys=True,
separators=(",", ":"), ensure_ascii=False, allow_nan=False)`. Builders seal their
records; assembly/validation never silently reseals changes. This detects accidental
record tampering, **not** malicious resealing; it is not a signature or whole-manifest
seal. The interval-spec digest is defined above; no whole-manifest seal or digest
for other top-level record groups is claimed.

## Synthetic tests only

```sh
python -m unittest discover -s tests/forensics -p test_ingestion.py -v
```

Probe subprocesses are mocked. Fixtures are synthetic JSON/bytes, not real media.
Dependency-free hash/probe/time tests run without `jsonschema`; schema/graph/CLI
success tests explicitly skip if it is unavailable. No network or real probes.
