"""
Analysis Worker Entry Point for SIDE AI Video Editor - Phase 3B Slice 3B.1.

This script is spawned by the Electron main process as a child subprocess.
It runs in .venv-intelligence (Python 3.12.10) with BELOW_NORMAL process
priority set by the caller.

Communication protocol (stdio JSON lines):
  Electron -> Worker (stdin):   {"command": "cancel"}
  Worker -> Electron (stdout):  {"event": "progress", "data": {...}}
                                 {"event": "complete", "data": {...}}
                                 {"event": "error",    "data": {"message": "..."}}

Concurrency limits:
  OMP_NUM_THREADS, MKL_NUM_THREADS, OPENBLAS_NUM_THREADS set to 4 at startup.
  Windows process priority is set by the Electron caller (BELOW_NORMAL_PRIORITY_CLASS).

Usage:
    python scripts/intelligence/analysis_worker.py <args_json_path>

args_json_path: path to a JSON file containing:
    {
        "job_id": str,
        "vod_id": str,
        "vod_path": str,
        "duration_sec": float,
        "has_audio": bool,
        "has_video": bool,
        "cache_root": str,          # .side-cache/vod-analysis directory
        "model_dir": str            # .side-cache/models directory
    }
"""

import json
import os
import sys
import threading

# Restrict BLAS/OpenMP threads before importing numpy or onnxruntime.
for _env in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS",
             "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_env, "4")

# Allow importing from project root (D:\SIDE-AI-EDITOR)
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from scripts.intelligence.vod_preparer import (
    probe_vod,
    extract_audio,
    build_chunk_ledger,
    PrepError,
    PrepCanceledError,
    CHUNK_DURATION_S,
)
from scripts.intelligence.coarse_analyzer import (
    run_coarse_analysis,
)
from scripts.intelligence.analysis_job import (
    AnalysisJob,
    get_or_create_job_dir,
    load_checkpoint,
    STATE_PREPARING,
    STATE_COARSE_ANALYSIS,
    STATE_TRIAGE,
    STATE_DETAILED_ANALYSIS,
    STATE_VISUAL_PROBING,
    STATE_HIGHLIGHT_SCORING,
    STATE_COMPLETED,
    STATE_PAUSED,
    STATE_FAILED,
    STATE_CANCELED,
    TERMINAL_STATES,
)


# ---------------------------------------------------------------------------
# Stdio communication helpers
# ---------------------------------------------------------------------------

_stdout_lock = threading.Lock()


def emit(event: str, data: dict) -> None:
    """Write a single JSON line to stdout (the Electron IPC pipe)."""
    msg = json.dumps({"event": event, "data": data})
    with _stdout_lock:
        sys.stdout.write(msg + "\n")
        sys.stdout.flush()


def emit_progress(job_id: str, stage: str, percent: float, message: str = "",
                  eta_seconds: float = None) -> None:
    emit("progress", {
        "job_id": job_id,
        "stage": stage,
        "percent": round(percent, 1),
        "message": message,
        "eta_seconds": eta_seconds,
    })


# ---------------------------------------------------------------------------
# Stdin command listener
# ---------------------------------------------------------------------------

def _listen_for_commands(cancel_event: threading.Event, pause_event: threading.Event, stream=None) -> None:
    """Block on stream (default sys.stdin) waiting for JSON commands or EOF on parent exit."""
    if stream is None:
        stream = sys.stdin
    try:
        for line in stream:
            try:
                msg = json.loads(line.strip())
                cmd = msg.get("command")
                if cmd == "cancel":
                    cancel_event.set()
                    return
                elif cmd == "pause":
                    pause_event.set()
                elif cmd == "resume":
                    pause_event.clear()
            except json.JSONDecodeError:
                pass
    except Exception:
        pass
    # Stdin closed (e.g. parent Electron process exited) -> cancel cleanly
    cancel_event.set()


def handle_flow_control(cancel_event: threading.Event, pause_event: threading.Event, job: AnalysisJob) -> bool:
    """Check cancel/pause events. Marks job and emits event if triggered. Returns False if interrupted."""
    if cancel_event.is_set():
        job.mark_canceled()
        emit("canceled", {"job_id": job.job_id, "vod_id": job.vod_id, "message": "Analysis canceled by user"})
        return False
    if pause_event.is_set():
        job.mark_paused()
        emit("paused", {"job_id": job.job_id, "vod_id": job.vod_id, "message": "Analysis paused by user"})
        return False
    return True


# ---------------------------------------------------------------------------
# Main analysis runner
# ---------------------------------------------------------------------------

def run(args: dict) -> None:
    job_id = args["job_id"]
    vod_id = args["vod_id"]
    vod_path = args["vod_path"]
    duration_sec = float(args["duration_sec"])
    has_audio = bool(args.get("has_audio", True))
    has_video = bool(args.get("has_video", True))
    cache_root = args["cache_root"]
    model_dir = args["model_dir"]

    model_path = os.path.join(model_dir, "silero_vad.onnx")
    job_dir = get_or_create_job_dir(cache_root, job_id)

    # --- Progress callback wired to emit ---
    def on_progress(evt: dict) -> None:
        emit("progress", evt)

    # --- Resume or create job ---
    total_chunks = len(build_chunk_ledger(duration_sec, CHUNK_DURATION_S))
    job = AnalysisJob(
        job_id=job_id,
        vod_id=vod_id,
        vod_path=vod_path,
        job_dir=job_dir,
        total_chunks=total_chunks,
        progress_cb=on_progress,
    )

    # Restore checkpoint if resuming
    existing_cp = load_checkpoint(job_dir)
    if existing_cp is not None:
        if existing_cp.status in TERMINAL_STATES:
            emit("error", {
                "job_id": job_id,
                "vod_id": vod_id,
                "message": f"Cannot resume job in terminal state: {existing_cp.status}",
            })
            return
        job.checkpoint = existing_cp
        emit_progress(job_id, existing_cp.status, 0.0, "Resuming from checkpoint")

    # --- Command listener thread ---
    cancel_event = job.cancel_event
    pause_event = threading.Event()
    t_cmd = threading.Thread(target=_listen_for_commands, args=(cancel_event, pause_event), daemon=True)
    t_cmd.start()

    def check_flow() -> bool:
        return handle_flow_control(cancel_event, pause_event, job)

    # ---- Stage 1: Prepare and extract audio --------------------------------
    job.transition(STATE_PREPARING, "Validating VOD and extracting audio")
    emit_progress(job_id, STATE_PREPARING, 2.0, "Extracting 16 kHz audio")

    wav_path = None
    if has_audio:
        wav_path = os.path.join(job_dir, "audio_16k.wav")
        # Resume: skip extraction if WAV already exists (previous run completed it)
        if not os.path.exists(wav_path):
            try:
                extract_audio(vod_path, wav_path, duration_sec=duration_sec,
                              cancel_event=cancel_event)
            except PrepCanceledError:
                job.mark_canceled()
                emit("canceled", {"job_id": job_id, "vod_id": vod_id, "message": "Audio preparation canceled"})
                return
            except PrepError as exc:
                if cancel_event and cancel_event.is_set():
                    job.mark_canceled()
                    emit("canceled", {"job_id": job_id, "vod_id": vod_id, "message": "Audio preparation canceled"})
                    return
                job.mark_failed(str(exc))
                emit("error", {"job_id": job_id, "vod_id": vod_id, "message": str(exc)})
                return
        job.set_wav_path(wav_path)

    if not check_flow():
        return

    emit_progress(job_id, STATE_PREPARING, 10.0, "Audio ready")

    # ---- Stage 2: Coarse multi-modal analysis ------------------------------
    job.transition(STATE_COARSE_ANALYSIS, "Running VAD and visual motion analysis")
    emit_progress(job_id, STATE_COARSE_ANALYSIS, 12.0, "Coarse analysis in progress")

    try:
        ledger = run_coarse_analysis(
            vod_path=vod_path,
            wav_path=wav_path,
            duration_sec=duration_sec,
            model_path=model_path,
            cancel_event=cancel_event,
            has_audio=has_audio,
            has_video=has_video,
        )
    except Exception as exc:
        job.mark_failed(f"Coarse analysis failed: {exc}")
        emit("error", {"job_id": job_id, "vod_id": vod_id, "message": str(exc)})
        return

    if not check_flow():
        return

    emit_progress(job_id, STATE_COARSE_ANALYSIS, 85.0, "Coarse analysis complete")

    # ---- Stage 2C: Triage persistence -------------------------------------
    job.transition(STATE_TRIAGE, "Writing triage ledger")

    ledger_path = os.path.join(job_dir, "triage_ledger.json")
    ledger.save(ledger_path)

    summary = ledger.summary()
    emit_progress(job_id, STATE_TRIAGE, 50.0, json.dumps(summary))

    if not check_flow():
        return

    # ---- Stage 3: Detailed audio & semantic analysis (Slice 3B.2) ---------
    detailed_evidence_path = None
    if has_audio and wav_path and os.path.exists(wav_path):
        job.transition(STATE_DETAILED_ANALYSIS, "Running detailed audio and semantic analysis")
        emit_progress(job_id, STATE_DETAILED_ANALYSIS, 52.0, "Detailed audio analysis in progress")

        whisper = None
        try:
            from scripts.intelligence.whisper_transcriber import WhisperTranscriber
            whisper = WhisperTranscriber(model_size_or_path="base", cpu_threads=4, local_files_only=True)
        except Exception as exc:
            err_msg = f"Detailed speech transcription model failed to load offline: {exc}"
            job.mark_failed(err_msg)
            emit("error", {"job_id": job_id, "vod_id": vod_id, "message": err_msg})
            return

        yamnet = None
        try:
            from scripts.intelligence.yamnet_classifier import create_default_yamnet_classifier
            yamnet = create_default_yamnet_classifier()
        except Exception as exc:
            emit("warning", {"job_id": job_id, "message": f"YAMNet classifier unavailable: {exc}"})

        def on_detailed_progress(evt: dict) -> None:
            raw_pct = evt.get("percent", 0.0)
            pct = 52.0 + (raw_pct * 0.45)
            emit_progress(job_id, STATE_DETAILED_ANALYSIS, pct, f"Interval {evt.get('current_interval', 0)} analyzed")

        from scripts.intelligence.detailed_analyzer import DetailedAnalyzer, AnalysisCanceledError
        analyzer = DetailedAnalyzer(
            job_dir=job_dir,
            vod_id=vod_id,
            job_id=job_id,
            whisper_transcriber=whisper,
            yamnet_classifier=yamnet,
            progress_cb=on_detailed_progress,
        )

        try:
            evidence = analyzer.run(ledger, wav_path, cancel_check=cancel_event.is_set)
            detailed_evidence_path = os.path.join(job_dir, "detailed_evidence.json")
        except AnalysisCanceledError:
            job.mark_canceled()
            emit("canceled", {"job_id": job_id, "vod_id": vod_id, "message": "Detailed analysis canceled"})
            return
        except Exception as exc:
            job.mark_failed(f"Detailed analysis failed: {exc}")
            emit("error", {"job_id": job_id, "vod_id": vod_id, "message": str(exc)})
            return

    if not check_flow():
        return

    # ---- Stage 4: Visual scene probing & multimodal correlation (Slice 3B.3)
    visual_evidence_path = None
    if has_video and vod_path and os.path.exists(vod_path):
        job.transition(STATE_VISUAL_PROBING, "Running visual scene probing and multimodal correlation")
        emit_progress(job_id, STATE_VISUAL_PROBING, 75.0, "Visual scene probing in progress")

        def on_visual_progress(evt: dict) -> None:
            raw_pct = evt.get("percent", 0.0)
            pct = 75.0 + (raw_pct * 0.23)
            emit_progress(job_id, STATE_VISUAL_PROBING, pct, f"Frame at {evt.get('timestamp_sec', 0.0):.1f}s analyzed")

        from scripts.intelligence.audio_models import DetailedAnalysisEvidence
        from scripts.intelligence.visual_prober import VisualProber, VisualProbingCanceledError

        prober = VisualProber(
            job_dir=job_dir,
            vod_id=vod_id,
            job_id=job_id,
            progress_cb=on_visual_progress,
        )

        audio_evidence_obj = None
        if detailed_evidence_path and os.path.exists(detailed_evidence_path):
            try:
                audio_evidence_obj = DetailedAnalysisEvidence.load(detailed_evidence_path)
            except Exception:
                pass

        try:
            vis_evidence = prober.run(
                vod_path=vod_path,
                duration_sec=duration_sec,
                detailed_audio_evidence=audio_evidence_obj,
                cancel_check=cancel_event.is_set,
            )
            visual_evidence_path = os.path.join(job_dir, "visual_evidence.json")
        except VisualProbingCanceledError:
            job.mark_canceled()
            emit("canceled", {"job_id": job_id, "vod_id": vod_id, "message": "Visual probing canceled"})
            return
        except Exception as exc:
            job.mark_failed(f"Visual scene probing failed: {exc}")
            emit("error", {"job_id": job_id, "vod_id": vod_id, "message": str(exc)})
            return

    if not check_flow():
        return

    # ---- Stage 5: Candidate Highlight Scoring (Slice 4A & 4B) ------------
    candidate_ledger_path = None
    job.transition(STATE_HIGHLIGHT_SCORING, "Scoring and ranking highlight candidates")
    emit_progress(job_id, STATE_HIGHLIGHT_SCORING, 90.0, "Integrating multi-modal timeline")

    try:
        from scripts.intelligence.timeline_integrator import TimelineIntegrator
        from scripts.intelligence.window_clusterer import WindowClusterer
        from scripts.intelligence.candidate_scorer import CandidateScorer

        integrator = TimelineIntegrator()
        timeline = integrator.integrate(
            duration_sec=duration_sec,
            triage_ledger=ledger.to_dict() if ledger else None,
            detailed_evidence=audio_evidence_obj.to_dict() if audio_evidence_obj else None,
            visual_evidence=vis_evidence.to_dict() if 'vis_evidence' in locals() and vis_evidence else None,
            expected_vod_id=vod_id,
        )

        if not check_flow():
            return

        emit_progress(job_id, STATE_HIGHLIGHT_SCORING, 94.0, "Clustering candidate windows")
        clusterer = WindowClusterer()
        windows = clusterer.cluster_and_window(timeline)

        if not check_flow():
            return

        emit_progress(job_id, STATE_HIGHLIGHT_SCORING, 97.0, f"Scoring {len(windows)} candidate windows")
        scorer = CandidateScorer()
        highlight_ledger = scorer.score_and_rank(windows, timeline)

        candidate_ledger_path = os.path.join(job_dir, "candidate_highlights.json")
        highlight_ledger.save(candidate_ledger_path)
        emit_progress(job_id, STATE_HIGHLIGHT_SCORING, 99.0, f"Generated {len(highlight_ledger.candidates)} candidates")
    except Exception as exc:
        emit("warning", {"message": f"Candidate highlight scoring warning: {exc}"})

    if not check_flow():
        return

    # ---- Complete ---------------------------------------------------------
    job.mark_completed(
        ledger_path,
        detailed_evidence_path=detailed_evidence_path,
        visual_evidence_path=visual_evidence_path,
        candidate_highlights_path=candidate_ledger_path,
    )
    emit("complete", {
        "job_id": job_id,
        "vod_id": vod_id,
        "ledger_path": ledger_path,
        "detailed_evidence_path": detailed_evidence_path,
        "visual_evidence_path": visual_evidence_path,
        "candidate_highlights_path": candidate_ledger_path,
        "summary": summary,
    })


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python analysis_worker.py <args_json_path>", file=sys.stderr)
        sys.exit(1)

    args_path = sys.argv[1]
    if not os.path.exists(args_path):
        print(f"Args file not found: {args_path}", file=sys.stderr)
        sys.exit(1)

    with open(args_path, encoding="utf-8") as fh:
        args_data = json.load(fh)

    run(args_data)
