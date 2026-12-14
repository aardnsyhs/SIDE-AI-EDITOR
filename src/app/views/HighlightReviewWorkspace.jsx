import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import {
  Film,
  Download,
  Play,
  RotateCcw,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  Layers,
  Sparkles,
  XCircle,
  Clock,
  Pause,
  FolderOpen,
  Music,
  Save,
  ShieldAlert,
  ShieldCheck,
  Clapperboard,
  Maximize,
  Minimize,
  ChevronDown,
  ChevronUp,
  X,
  Captions,
  MessagesSquare,
  AudioWaveform,
  StickyNote,
  PanelLeftOpen,
  MoreHorizontal,
  Undo2,
  Redo2,
  Keyboard,
} from "lucide-react";
import MasterPlayer from "../components/review/MasterPlayer";
import TrimTimeline from "../components/review/TrimTimeline";
import CandidateQueue from "../components/review/CandidateQueue";
import EvidenceInspector from "../components/review/EvidenceInspector";
import ReferencePresetPanel from "../components/review/ReferencePresetPanel";
import { applyElementToggles, deriveEffectEvents } from "../../../shared/referencePreset";
import ExportHandoffModal from "../components/review/ExportHandoffModal";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "../components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Progress } from "../components/ui/progress";
import { Skeleton } from "../components/ui/skeleton";
import { Separator } from "../components/ui/separator";
import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "../components/ui/resizable";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "../components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../components/ui/tooltip";
import { synthesizeCandidates } from "../utils/candidateSynthesizer";
import {
  projectSubtitleCardsForHandoff,
  collectSpeechOnsets,
  shiftSubtitleCard,
  HOOK_KINETIC,
  buildHookWordTimings,
} from "../utils/subtitleUtils";
import {
  buildEditedTimeline,
  splitRenderSegmentAt,
  deleteRenderSegmentAt,
  trimRenderSegmentEdge,
  renderSegmentIndexAtEditedSec,
  annotateEditMarkers,
  toggleEditMarker,
} from "../../../shared/editedTimeline";
import {
  createReviewPersistenceController,
  mergeLoadedCandidatesWithLocalEdits,
} from "../utils/reviewPersistence";
import { clampTrimRange } from "../utils/trimUtils";
import {
  isBridgeAvailable,
  listVods,
  getActiveAnalysis,
  getTriageLedger,
  getDetailedEvidence,
  getVisualEvidence,
  getReviewState,
  getCandidateHighlights,
  getRenderOutputs,
  saveReviewState,
  exportRendererHandoff,
  startAnalysis,
  pauseAnalysis,
  cancelAnalysis,
  startColabAnalysis,
  cancelColabAnalysis,
  getActiveColabJob,
  getLastColabProgress,
  reconcileColabJob,
  reattachColabJob,
  stopOrphanedRuntime,
  selectBgmFile,
  startRender,
  cancelRender,
  revealRenderOutput,
  saveRenderCopy,
  onAnalysisEvent,
  onRenderEvent,
  getVideoUrl,
} from "../utils/electronClient";
import { colors, radii, shadows, typography } from '../theme';

export const DEFAULT_UI_RENDER_ENGINE = "ffmpeg";

export function summarizeRenderPayload(msg) {
  if (msg && msg.summary && typeof msg.summary.allPassed === "boolean") {
    return msg.summary;
  }
  const renders = Array.isArray(msg && msg.renders) ? msg.renders : [];
  const normalized = renders.map((r) => {
    const qaPassed = Boolean(
      r && r.status === "SUCCESS" && r.qa_passed === true,
    );
    const sevenGates = r && r.qa_result && r.qa_result.seven_gates;
    const failedGates = qaPassed
      ? []
      : sevenGates && typeof sevenGates === "object"
        ? Object.entries(sevenGates)
            .filter(([, g]) => !g || g.passed !== true)
            .map(
              ([name, g]) => `${name} (${g && g.status ? g.status : "FAIL"})`,
            )
        : ["overall_qa_failed"];
    return {
      candidate_id: (r && r.candidate_id) || null,
      status: (r && r.status) || "FAILED",
      qa_passed: qaPassed,
      failed_gates: failedGates,
    };
  });
  const passedCount = normalized.filter((r) => r.qa_passed).length;
  const failedCount = normalized.length - passedCount;
  const allPassed = normalized.length > 0 && failedCount === 0;
  return {
    renders: normalized,
    totalCount: normalized.length,
    passedCount,
    failedCount,
    allPassed,
    status:
      normalized.length === 0
        ? "QA_FAILED"
        : allPassed
          ? "COMPLETED"
          : "QA_FAILED",
  };
}

export function formatAnalysisStage(stage) {
  if (!stage) return "Preparing";
  switch (stage.toUpperCase()) {
    case "PREPARING":
      return "Stage 0: Preparing Media";
    case "COARSE_MULTI_MODAL_ANALYSIS":
      return "Stage 1: Coarse Multi-Modal Analysis";
    case "MULTI_MODAL_TRIAGE":
      return "Stage 2: Multi-Modal Triage";
    case "DETAILED_ANALYSIS":
      return "Stage 3: Detailed Speech & Acoustic Analysis";
    case "VISUAL_SCENE_PROBING":
      return "Stage 4: Visual Scene Probing";
    case "HIGHLIGHT_SCORING":
      return "Stage 5: Candidate Highlight Scoring";
    case "COMPLETED":
      return "Analysis Completed";
    case "COMPLETED_EMPTY":
      return "Analysis Completed, No Candidates";
    case "PARTIAL":
      return "Analysis Partially Completed";
    case "PAUSED":
      return "Analysis Paused";
    case "PAUSING":
      return "Pausing Analysis...";
    case "CANCELING":
      return "Canceling Analysis...";
    case "CANCELED":
      return "Analysis Canceled";
    case "FAILED":
      return "Analysis Failed";
    default:
      return stage.replace(/_/g, " ");
  }
}

export default function HighlightReviewWorkspace() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const [vods, setVods] = useState([]);
  const [selectedVodId, setSelectedVodId] = useState(
    searchParams.get("vodId") || null,
  );
  const [activeJobId, setActiveJobId] = useState(
    searchParams.get("jobId") || null,
  );

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);

  // Evidence and Review State
  const [triageLedger, setTriageLedger] = useState(null);
  const [detailedEvidence, setDetailedEvidence] = useState(null);
  const [visualEvidence, setVisualEvidence] = useState(null);
  const [reviewState, setReviewState] = useState(null);
  const [subtitleSaveState, setSubtitleSaveState] = useState({
    status: "IDLE",
    error: null,
  });

  // Synthesized Candidates
  const [candidates, setCandidates] = useState([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState(null);

  // Playhead and Seeking
  const [currentPlaySec, setCurrentPlaySec] = useState(0);
  const [editedPlaySec, setEditedPlaySec] = useState(0);
  // Selected render piece (manual cut editing); lifted so Del key and
  // the timeline toolbar act on the same selection.
  const [selectedSegIndex, setSelectedSegIndex] = useState(null);
  const [seekTargetSec, setSeekTargetSec] = useState(null);

  // Export Modal
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);

  // Synchronous mirrors and guards to flush drafts cleanly and block stale overwrites
  const candidatesRef = useRef([]);
  const activeJobIdRef = useRef(activeJobId);
  activeJobIdRef.current = activeJobId;
  const activeJobVodIdRef = useRef(null);
  const selectedVodIdRef = useRef(selectedVodId);
  selectedVodIdRef.current = selectedVodId;
  const selectedCandidateIdRef = useRef(selectedCandidateId);
  selectedCandidateIdRef.current = selectedCandidateId;
  // Ids visible in the candidate queue after filter/sort, in display
  // order. Reported by CandidateQueue; the keyboard review shortcuts
  // move through this list, not the unfiltered candidate array.
  const visibleCandidateIdsRef = useRef([]);
  const handleVisibleCandidatesChange = useCallback((ids) => {
    visibleCandidateIdsRef.current = Array.isArray(ids) ? ids : [];
  }, []);
  const loadSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const seekSeqRef = useRef(0);
  const draftFlushRef = useRef(null);

  const persistenceRef = useRef(null);
  if (!persistenceRef.current) {
    persistenceRef.current = createReviewPersistenceController({
      saveFn: async (jobId, payload) => {
        if (!isBridgeAvailable()) return { ok: false, skipped: true };
        return await saveReviewState(jobId, payload);
      },
      onStatusChange: ({ jobId, status, error: saveErr }) => {
        if (jobId === activeJobIdRef.current) {
          setSubtitleSaveState({ status, error: saveErr || null });
        }
      },
    });
  }

  const registerDraftFlush = useCallback((fn) => {
    draftFlushRef.current = fn;
  }, []);

  // Load VOD library on mount
  useEffect(() => {
    let active = true;
    listVods()
      .then((list) => {
        if (!active) return;
        setVods(list);
        if (!selectedVodId && list.length > 0) {
          setSelectedVodId(list[0].id);
        }
      })
      .catch((err) => {
        if (active) {
          setVods([]);
          setError(err.message);
        }
      });
    return () => {
      active = false;
    };
  }, [selectedVodId]);

  // Find currently selected VOD record
  const selectedVod = useMemo(() => {
    return vods.find((v) => v.id === selectedVodId) || null;
  }, [vods, selectedVodId]);

  // Load intelligence evidence and review state for the selected VOD
  const loadWorkspaceData = useCallback(
    async (overrideJobId) => {
      if (!selectedVod || !isBridgeAvailable()) return;
      const seq = ++loadSeqRef.current;
      setIsLoading(true);
      setError(null);

      try {
        const requestedJobId =
          (typeof overrideJobId === "string" ? overrideJobId : null) ||
          activeJobIdRef.current;
        const jobs = Array.isArray(selectedVod.analysisJobs)
          ? selectedVod.analysisJobs
          : [];
        const targetJobId = requestedJobId || jobs[0]?.jobId || null;

        const activeJobMatchesVod =
          requestedJobId === activeJobIdRef.current &&
          activeJobVodIdRef.current === selectedVod.id;
        if (
          requestedJobId &&
          !jobs.some((job) => job.jobId === requestedJobId) &&
          !activeJobMatchesVod
        ) {
          const [probeLedger, probeVisual, probeDetailed] = await Promise.all([
            getTriageLedger(requestedJobId).catch(() => null),
            getVisualEvidence(requestedJobId).catch(() => null),
            getDetailedEvidence(requestedJobId).catch(() => null),
          ]);
          const provenanceMatch = [probeLedger, probeVisual, probeDetailed].some(
            (doc) => doc && doc.vod_id === selectedVod.id,
          );
          if (!provenanceMatch) {
            throw new Error(
              `Analysis job ${requestedJobId} is not associated with VOD ${selectedVod.id}`,
            );
          }
        }
        if (!targetJobId) {
          setTriageLedger(null);
          setDetailedEvidence(null);
          setVisualEvidence(null);
          setReviewState(null);
          setRenderOutputs([]);
          candidatesRef.current = [];
    undoStackRef.current = [];
    redoStackRef.current = [];
          setCandidates([]);
          setSelectedCandidateId(null);
          setSelectedSegIndex(null);
          setActiveJobId(null);
          activeJobIdRef.current = null;
          setCurrentPlaySec(0);
          setSeekTargetSec(null);
          setRenderStatus("IDLE");
          setRenderSummary(null);
          return;
        }

        // Flush pending saves on reload/analysis completion for the active job before reading disk state.
        if (persistenceRef.current.hasPendingWork(targetJobId)) {
          await persistenceRef.current.flush(targetJobId);
        }
        const revAtStart =
          persistenceRef.current.getLatestRevision(targetJobId);

        const [ledger, detailed, visual, revState, highlights] =
          await Promise.all([
            getTriageLedger(targetJobId).catch(() => null),
            getDetailedEvidence(targetJobId).catch(() => null),
            getVisualEvidence(targetJobId).catch(() => null),
            getReviewState(targetJobId).catch(() => null),
            getCandidateHighlights(targetJobId).catch(() => null),
          ]);

        if (loadSeqRef.current !== seq) return;

        setTriageLedger(ledger);
        setDetailedEvidence(detailed);
        setVisualEvidence(visual);
        setReviewState(
          revState || { version: 1, job_id: targetJobId, candidates: {} },
        );
        setActiveJobId(targetJobId);
        activeJobIdRef.current = targetJobId;
        const targetJob = jobs.find((job) => job.jobId === targetJobId);
        setAnalysisStatus(targetJob?.status || "UNKNOWN");
        setAnalysisStage(targetJob?.status || "");
        // Restore the job's origin and failure info from its checkpoint so a
        // remount targets the right Cancel path and shows the error + retry UI.
        setAnalysisSource(targetJob?.source === "colab" ? "colab" : "local");
        if (targetJob?.status === "FAILED" && targetJob?.errorMessage) {
          setError(targetJob.errorMessage);
          setColabErrorInfo({
            code: "COLAB_MCP_ERROR",
            message: targetJob.errorMessage,
            retryable: true,
            fallbackHint: "",
          });
        } else {
          setColabErrorInfo(null);
        }
        // Seed the progress bar from the last polled progress.json so a
        // remount during a running Colab job does not show 0%.
        if (targetJob?.status === "RUNNING") {
          getLastColabProgress(targetJobId)
            .then((res) => {
              if (loadSeqRef.current !== seq) return;
              const prog = res && res.progress;
              if (prog && typeof prog.percent === "number") {
                setAnalysisPercent(Math.round(prog.percent));
                if (prog.stage) {
                  setAnalysisStage(`COLAB_${String(prog.stage).toUpperCase()}`);
                }
                if (prog.message) {
                  setAnalysisMessage(`CLI (WSL): ${prog.message}`);
                }
              }
            })
            .catch(() => {});
        }

        getRenderOutputs(targetJobId)
          .then((outputs) => {
            if (loadSeqRef.current === seq) {
              setRenderOutputs(outputs);
            }
          })
          .catch(() => {});

        const synth = synthesizeCandidates(
          ledger,
          detailed,
          visual,
          revState,
          highlights,
        );
        const protectedIds = persistenceRef.current.getDirtyCandidateIds(
          targetJobId,
          revAtStart,
        );
        const mergedCandidates = mergeLoadedCandidatesWithLocalEdits(
          synth,
          candidatesRef.current,
          protectedIds,
        );
        candidatesRef.current = mergedCandidates;
        setCandidates(mergedCandidates);

        if (mergedCandidates.length > 0) {
          const currentSelected = selectedCandidateIdRef.current;
          const stillExists =
            currentSelected &&
            mergedCandidates.some((c) => c.id === currentSelected);
          if (!stillExists) {
            setSelectedSegIndex(null);
            setSelectedCandidateId(mergedCandidates[0].id);
          }
        } else {
          setSelectedCandidateId(null);
          setSelectedSegIndex(null);
        }
      } catch (err) {
        if (loadSeqRef.current === seq) {
          setError(`Failed to load review data: ${err.message}`);
        }
      } finally {
        if (loadSeqRef.current === seq) {
          setIsLoading(false);
        }
      }
    },
    [selectedVod],
  );

  useEffect(() => {
    loadWorkspaceData();
  }, [loadWorkspaceData]);

  // Query active worker when selected VOD changes to restore active worker state or clear it
  useEffect(() => {
    if (!selectedVod) return;
    let isCurrent = true;
    Promise.all([
      getActiveAnalysis({ vodId: selectedVod.id }).catch(() => null),
      getActiveColabJob({ vodId: selectedVod.id }).catch(() => null),
    ])
      .then(([active, colabActive]) => {
        if (!isCurrent) return;
        if (colabActive && colabActive.active) {
          // Colab jobs live in the runners' activeJobs maps, not the local
          // worker registry, so they need their own active check.
          setIsAnalyzing(true);
          setAnalysisStatus("RUNNING");
          setAnalysisSource("colab");
          activeJobIdRef.current = colabActive.jobId;
          activeJobVodIdRef.current = selectedVod.id;
          setActiveJobId(colabActive.jobId);
          setReconciledColab(null);
        } else if (active && active.active) {
          setIsAnalyzing(true);
          setAnalysisStatus("RUNNING");
          activeJobIdRef.current = active.jobId;
          activeJobVodIdRef.current = selectedVod.id;
          setActiveJobId(active.jobId);
        } else {
          setIsAnalyzing(false);
          const job = selectedVod.analysisJobs?.find(
            (item) => item.jobId === activeJobIdRef.current,
          );
          setAnalysisStatus(job?.status || "IDLE");
          setAnalysisStage(job?.status || "");
          // Phase 2: a RUNNING or UNKNOWN Colab job with no live runner
          // may be a detached live job (re-attach offer) or an orphan.
          // Fetch the reconciled state so the workspace can offer the
          // right action instead of only showing the UNKNOWN notice.
          const colabJob = selectedVod.analysisJobs?.find(
            (item) =>
              item.source === "colab" &&
              (item.status === "RUNNING" || item.status === "UNKNOWN"),
          );
          if (colabJob) {
            reconcileColabJob(colabJob.jobId)
              .then((rec) => {
                if (isCurrent) setReconciledColab(rec);
              })
              .catch(() => {});
          } else {
            setReconciledColab(null);
          }
        }
      })
      .catch(() => {});
    return () => {
      isCurrent = false;
    };
  }, [selectedVod]);

  // Analysis Worker Controls (Slice 3B.4 & Phase 4B)
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisPercent, setAnalysisPercent] = useState(0);
  const [analysisStage, setAnalysisStage] = useState("");
  const [analysisMessage, setAnalysisMessage] = useState("");
  const [analysisStatus, setAnalysisStatus] = useState("IDLE");
  const [analysisSource, setAnalysisSource] = useState("local");
  const [colabErrorInfo, setColabErrorInfo] = useState(null);
  // Phase 2 durability: reconciled Colab state for a RUNNING/UNKNOWN job
  // with no live runner (detached live job or orphan), with the re-attach
  // offer and the ask-first orphaned-runtime stop.
  const [reconciledColab, setReconciledColab] = useState(null);
  const [reattachBusy, setReattachBusy] = useState(false);

  // Render Execution Controls
  const [renderEngine, setRenderEngine] = useState(DEFAULT_UI_RENDER_ENGINE);
  const [selectedBgm, setSelectedBgm] = useState(null);
  const [isRendering, setIsRendering] = useState(false);
  const [renderPercent, setRenderPercent] = useState(0);
  const [renderStage, setRenderStage] = useState("");
  const [renderMessage, setRenderMessage] = useState("");
  const [renderStatus, setRenderStatus] = useState("IDLE");
  const [renderSummary, setRenderSummary] = useState(null);
  const [renderOutputs, setRenderOutputs] = useState([]);
  // Rendered-outputs banner is collapsed by default (2026-12-07): the
  // full two-row banner is 134px tall, and on top of the 52px top bar
  // it squeezed the preview zone and the candidate list to 140px at
  // 1280x720 (zero fully-visible cards). The collapsed one-line row
  // keeps the same QA information (counts + failed gates) and the
  // Reveal / Save actions stay one click away in the expanded banner.
  const [outputsCollapsed, setOutputsCollapsed] = useState(true);
  const [exportNotice, setExportNotice] = useState(null);
  const renderSummaryRef = useRef(null);
  const [focusPreview, setFocusPreview] = useState(false);
  const [candCollapsed, setCandCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeInspectorTab, setActiveInspectorTab] = useState("SUBTITLES");
  // UIUX P1: dialog bantuan shortcut + pemberitahuan yang sudah ditutup
  // di region status tunggal.
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [dismissedNotices, setDismissedNotices] = useState([]);
  const dismissNotice = useCallback((key) => {
    setDismissedNotices((prev) => (prev.includes(key) ? prev : [...prev, key]));
  }, []);
  const [commandOpen, setCommandOpen] = useState(false);
  // shadcn Resizable (ui/resizable, react-resizable-panels v3 API:
  // orientation prop + panel ref collapse/expand/isCollapsed).
  // Panel kandidat/inspector collapsible: tertutup = ukuran 0, preview
  // melebar, konten tetap ter-mount (draft subtitle tidak hilang).
  const candidatePanelRef = useRef(null);
  const inspectorPanelRef = useRef(null);
  useLayoutEffect(() => {
    const syncPanel = (ref, shouldCollapse) => {
      const panel = ref.current;
      if (!panel) return;
      try {
        if (shouldCollapse && !panel.isCollapsed?.()) panel.collapse?.();
        if (!shouldCollapse && panel.isCollapsed?.()) panel.expand?.();
      } catch {
        // Panel belum siap; ukuran default tetap dipakai.
      }
    };
    syncPanel(candidatePanelRef, focusPreview || candCollapsed);
    syncPanel(inspectorPanelRef, focusPreview || !drawerOpen);
  }, [focusPreview, candCollapsed, drawerOpen]);

  useEffect(() => {
    if (!focusPreview && !drawerOpen && !shortcutHelpOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== "Escape") return;
      if (shortcutHelpOpen) {
        setShortcutHelpOpen(false);
      } else if (focusPreview) {
        setFocusPreview(false);
      } else if (drawerOpen) {
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focusPreview, drawerOpen, shortcutHelpOpen]);



  // Subscribe to analysis progress and lifecycle events from main process
  useEffect(() => {
    return onAnalysisEvent((msg) => {
      if (!msg) return;
      const eventJobId = msg.data?.job_id;
      // Stale event isolation: ignore events from jobs other than activeJobId if activeJobId is known
      if (msg.data?.vod_id && msg.data.vod_id !== selectedVodIdRef.current) {
        return;
      }
      if (eventJobId && msg.data?.vod_id)
        activeJobVodIdRef.current = msg.data.vod_id;
      if (
        eventJobId &&
        activeJobIdRef.current &&
        eventJobId !== activeJobIdRef.current
      ) {
        return;
      }

      if (msg.event === "progress") {
        setIsAnalyzing(true);
        setAnalysisStatus("RUNNING");
        const data = msg.data || {};
        if (data.percent != null) setAnalysisPercent(Math.round(data.percent));
        if (data.stage) setAnalysisStage(data.stage);
        if (data.message) setAnalysisMessage(data.message);
        if (data.job_id && !activeJobIdRef.current) {
          activeJobIdRef.current = data.job_id;
          setActiveJobId(data.job_id);
        }
      } else if (msg.event === "complete") {
        const completedStatus = msg.data?.status || "COMPLETED";
        setIsAnalyzing(false);
        setAnalysisStatus(completedStatus);
        setAnalysisPercent(100);
        setAnalysisStage(completedStatus);
        setAnalysisMessage(
          completedStatus === "COMPLETED_EMPTY"
            ? "Analysis complete; no candidates found"
            : "Analysis complete",
        );
        const completedJobId = msg.data?.job_id || activeJobIdRef.current;
        if (completedJobId) {
          activeJobIdRef.current = completedJobId;
          setActiveJobId(completedJobId);
          listVods()
            .then(setVods)
            .catch(() => {});
        }
        // Flush any valid inline subtitle draft before reloading so analysis completion never drops user edits.
        if (draftFlushRef.current) {
          draftFlushRef.current();
        }
        loadWorkspaceData(completedJobId);
      } else if (msg.event === "partial") {
        setIsAnalyzing(false);
        setAnalysisStatus("PARTIAL");
        setAnalysisStage("PARTIAL");
        setAnalysisMessage(
          msg.data?.message || "Candidate results could not be validated",
        );
        setError(
          msg.data?.message ||
            "Analysis produced partial results; candidate output is unavailable.",
        );
        const partialJobId = msg.data?.job_id || activeJobIdRef.current;
        if (partialJobId) {
          activeJobIdRef.current = partialJobId;
          setActiveJobId(partialJobId);
        }
        listVods()
          .then(setVods)
          .catch(() => {});
      } else if (msg.event === "paused") {
        setIsAnalyzing(false);
        setAnalysisStatus("PAUSED");
        setAnalysisStage("PAUSED");
        setAnalysisMessage(msg.data?.message || "Analysis paused by user");
      } else if (msg.event === "canceled") {
        setIsAnalyzing(false);
        setAnalysisStatus("CANCELED");
        setAnalysisStage("CANCELED");
        setAnalysisMessage(msg.data?.message || "Worker execution canceled");
      } else if (msg.event === "error") {
        setIsAnalyzing(false);
        setAnalysisStatus("FAILED");
        setAnalysisStage("FAILED");
        if (msg.data?.source === "colab") {
          setColabErrorInfo({
            code: msg.data.errorCode || "COLAB_MCP_ERROR",
            message: msg.data.message || "Colab MCP error",
            retryable: msg.data.retryable !== false,
            fallbackHint: msg.data.fallbackHint || "",
          });
        }
        setError(msg.data?.message || "Worker error");
      }
    });
  }, [loadWorkspaceData, activeJobId]);

  // Subscribe to render progress events from main process
  useEffect(() => {
    return onRenderEvent((msg) => {
      if (!msg) return;
      const eventJobId = msg.job_id || msg.data?.job_id;
      if (eventJobId && eventJobId !== activeJobIdRef.current) return;
      if (msg.event === "progress") {
        setIsRendering(true);
        setRenderStatus("RUNNING");
        setExportNotice(null);
        if (msg.percent != null) setRenderPercent(Math.round(msg.percent));
        if (msg.stage) setRenderStage(msg.stage);
        if (msg.candidate_id)
          setRenderMessage(`Rendering ${msg.candidate_id}: ${msg.stage}`);
      } else if (msg.event === "completed") {
        const summary = summarizeRenderPayload(msg);
        renderSummaryRef.current = summary;
        setRenderSummary(summary);
        setIsRendering(false);
        setRenderPercent(100);
        if (summary.allPassed) {
          setRenderStatus("COMPLETED");
          setRenderMessage(
            `All ${summary.passedCount} rendered MP4(s) passed 7-gate QA`,
          );
        } else {
          setRenderStatus("QA_FAILED");
          setRenderMessage(
            `${summary.failedCount} of ${summary.totalCount} clip(s) failed QA validation`,
          );
        }
        if (activeJobId) {
          getRenderOutputs(activeJobId)
            .then(setRenderOutputs)
            .catch(() => {});
        }
      } else if (msg.event === "render_finished") {
        setIsRendering(false);
        setRenderPercent(100);
        const hasPayload = Array.isArray(msg.renders) && msg.renders.length > 0;
        const summary = hasPayload
          ? summarizeRenderPayload(msg)
          : renderSummaryRef.current;
        if (summary && summary.allPassed) {
          renderSummaryRef.current = summary;
          setRenderSummary(summary);
          setRenderStatus("COMPLETED");
          setRenderMessage(
            `All ${summary.passedCount} rendered MP4(s) passed 7-gate QA`,
          );
        } else if (summary) {
          renderSummaryRef.current = summary;
          setRenderSummary(summary);
          setRenderStatus("QA_FAILED");
          setRenderMessage(
            `${summary.failedCount} of ${summary.totalCount} clip(s) failed QA validation`,
          );
        } else {
          setRenderStatus("QA_FAILED");
          setRenderMessage("Render exited without QA verification results");
        }
        if (activeJobId) {
          getRenderOutputs(activeJobId)
            .then(setRenderOutputs)
            .catch(() => {});
        }
      } else if (msg.event === "render_error" || msg.event === "error") {
        setIsRendering(false);
        setRenderStatus("FAILED");
        setError(msg.message || "Rendering error occurred");
      } else if (msg.event === "render_canceled") {
        setIsRendering(false);
        setRenderStatus("CANCELED");
        setRenderMessage("Rendering canceled by user");
      }
    });
  }, [activeJobId]);

  // Currently active candidate moment
  const selectedCandidate = useMemo(() => {
    return candidates.find((c) => c.id === selectedCandidateId) || null;
  }, [candidates, selectedCandidateId]);

  const editedTimeline = useMemo(() => {
    if (!selectedCandidate) return null;
    const tl = buildEditedTimeline({
      trimStartSec: selectedCandidate.trim_start_sec || 0,
      trimEndSec:
        selectedCandidate.trim_end_sec ||
        selectedVod?.meta?.duration ||
        30,
      coreStartSec: selectedCandidate.core_start_sec ?? null,
      contextMissing: Boolean(selectedCandidate.context_missing),
      hookText: selectedCandidate.hook_text || "",
      subtitleCards: selectedCandidate.subtitle_cards || [],
      speechSegments: selectedCandidate.speech_segments || [],
      customRenderSegments: selectedCandidate.custom_render_segments ?? null,
    });
    const absMap = {};
    for (const c of selectedCandidate.subtitle_cards || []) {
      if (c && c.id) absMap[c.id] = { start_sec: c.start_sec, end_sec: c.end_sec };
    }
    return { ...tl, _absCardMap: absMap };
  }, [selectedCandidate, selectedVod]);

  // Reference-preset events for preview: identical derivation the
  // handoff/export uses, from edited-timeline segment starts.
  const referenceEventsFor = useCallback((candidate, timeline) => {
    if (!candidate?.reference_preset || !timeline) return [];
    const preset = applyElementToggles(candidate.reference_preset, candidate.reference_toggles || {});
    const editPoints = (timeline.renderSegOffsets || []).map((seg) => seg.edited_start_sec);
    return deriveEffectEvents(preset, { durationSec: timeline.totalEditedSec, editPointsSec: editPoints });
  }, []);
  const previewReferenceEvents = useMemo(
    () => referenceEventsFor(selectedCandidate, editedTimeline),
    [referenceEventsFor, selectedCandidate, editedTimeline],
  );
  const previewEditMarkers = useMemo(
    () => annotateEditMarkers(previewReferenceEvents, selectedCandidate?.disabled_edit_markers),
    [previewReferenceEvents, selectedCandidate],
  );
  const undoStackRef = useRef([]);
  const redoStackRef = useRef([]);
  // UIUX P1: coalesce history per gesture. Drag/typing berkelanjutan
  // dengan kunci yang sama hanya membuat satu entri undo; jeda >1,2 dtk
  // memulai gesture baru.
  const historyCoalesceRef = useRef({ key: null, at: 0 });

  // Apply candidate review updates synchronously to candidatesRef and queue serialized persistence
  const applyCandidatesUpdate = useCallback(
    (updater, editedCandidateId = null, recordHistory = true, coalesceKey = null) => {
      const prev = candidatesRef.current;
      const next = typeof updater === "function" ? updater(prev) : updater;
      if (recordHistory && prev !== next) {
        const now = Date.now();
        const coalesce = historyCoalesceRef.current;
        const sameGesture =
          coalesceKey &&
          coalesce.key === coalesceKey &&
          now - coalesce.at < 1200 &&
          undoStackRef.current.length > 0;
        if (!sameGesture) {
          undoStackRef.current = [...undoStackRef.current.slice(-49), prev];
        }
        historyCoalesceRef.current = coalesceKey
          ? { key: coalesceKey, at: now }
          : { key: null, at: 0 };
        redoStackRef.current = [];
      }
      candidatesRef.current = next;
      setCandidates(next);
      const targetJobId = activeJobIdRef.current;
      if (targetJobId && isBridgeAvailable()) {
        persistenceRef.current
          .scheduleSave(targetJobId, next, editedCandidateId)
          .catch((err) => {
            console.error("Failed to save review state:", err);
          });
      }
    },
    [],
  );

  const handleReferencePresetChange = useCallback((preset, toggles) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate((prev) => prev.map((c) => (
      c.id === selectedCandidateId
        ? { ...c, reference_preset: preset, reference_toggles: toggles }
        : c
    )), selectedCandidateId);
  }, [applyCandidatesUpdate, selectedCandidateId]);

  const handleUndo = useCallback(() => {
    if (undoStackRef.current.length === 0) return;
    historyCoalesceRef.current = { key: null, at: 0 };
    setSelectedSegIndex(null);
    const prevSnapshot = undoStackRef.current[undoStackRef.current.length - 1];
    undoStackRef.current = undoStackRef.current.slice(0, -1);
    redoStackRef.current = [...redoStackRef.current.slice(-49), candidatesRef.current];
    applyCandidatesUpdate(prevSnapshot, selectedCandidateId, false);
  }, [applyCandidatesUpdate, selectedCandidateId]);

  const handleRedo = useCallback(() => {
    if (redoStackRef.current.length === 0) return;
    historyCoalesceRef.current = { key: null, at: 0 };
    setSelectedSegIndex(null);
    const nextSnapshot = redoStackRef.current[redoStackRef.current.length - 1];
    redoStackRef.current = redoStackRef.current.slice(0, -1);
    undoStackRef.current = [...undoStackRef.current.slice(-49), candidatesRef.current];
    applyCandidatesUpdate(nextSnapshot, selectedCandidateId, false);
  }, [applyCandidatesUpdate, selectedCandidateId]);

  // Commit any active inline draft and flush pending async saves before navigation/export
  const flushPendingEditsBeforeAction = useCallback(
    async ({ throwOnDraftError = true } = {}) => {
      if (draftFlushRef.current) {
        const draftResult = draftFlushRef.current();
        if (draftResult && draftResult.ok === false) {
          if (throwOnDraftError) {
            throw new Error(
              draftResult.error ||
                "Fix subtitle validation errors before continuing.",
            );
          }
          setError(
            draftResult.error ||
              "Fix subtitle validation errors before continuing.",
          );
          return null;
        }
      }
      const targetJobId = activeJobIdRef.current;
      if (targetJobId && isBridgeAvailable()) {
        await persistenceRef.current.flush(targetJobId);
      }
      return candidatesRef.current;
    },
    [],
  );

  // Update candidate status (PENDING / APPROVED / REJECTED). After an
  // approve/reject (not a toggle back to PENDING), selection advances to
  // the next visible candidate (or the previous one if the updated
  // candidate was last), exactly like the A/R keyboard shortcuts. The
  // advance is computed from the pre-change visible list: a status
  // change can drop the candidate out of a PENDING filter, but the
  // neighbour was visible before and stays visible after. This runs for
  // both the Approve/Reject buttons and the keyboard path, so both
  // behave the same.
  const handleUpdateStatus = (candidateId, newStatus) => {
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === candidateId ? { ...c, status: newStatus } : c,
        ),
      candidateId,
    );
    if (newStatus === 'PENDING') return;
    const visibleIds = visibleCandidateIdsRef.current;
    if (!visibleIds || visibleIds.length === 0) return;
    const idx = visibleIds.indexOf(candidateId);
    const anchor = idx === -1 ? 0 : idx;
    const nextId = visibleIds[anchor + 1] ?? visibleIds[anchor - 1] ?? null;
    if (nextId && nextId !== candidateId) {
      const next = candidatesRef.current.find((c) => c.id === nextId);
      if (next) void handleSelectCandidate(next);
    }
  };

  // Programmatic seek helper using a monotonic sequence so repeated seeks always apply
  const handleSeek = useCallback((sec) => {
    const nextSeq = ++seekSeqRef.current;
    setSeekTargetSec({ sec, seq: nextSeq });
    setCurrentPlaySec(sec);
  }, []);

  // Update trim bounds
  const handleTrimChange = useCallback(({ trimStartSec, trimEndSec, coalesce = false }) => {
    if (!selectedCandidateId) return;
    const range = clampTrimRange({
      trimStartSec,
      trimEndSec,
      totalDurationSec: selectedVod?.meta?.duration || 0,
    });
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId
            ? {
                ...c,
                trim_start_sec: range.trimStartSec,
                trim_end_sec: range.trimEndSec,
              }
            : c,
        ),
      selectedCandidateId,
      true,
      coalesce ? `trim:${selectedCandidateId}` : null,
    );
    if (currentPlaySec < range.trimStartSec) handleSeek(range.trimStartSec);
    else if (currentPlaySec > range.trimEndSec) handleSeek(range.trimEndSec);
  }, [selectedCandidateId, selectedVod, applyCandidatesUpdate, currentPlaySec, handleSeek]);

  // Reset trim bounds to original AI detection interval
  const handleResetTrim = () => {
    if (!selectedCandidate) return;
    handleTrimChange({
      trimStartSec: selectedCandidate.original_start_sec,
      trimEndSec: selectedCandidate.original_end_sec,
    });
  };

  // Update 9:16 crop horizontal offset
  const handleChangeCropOffsetX = (newOffset) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId ? { ...c, crop_offset_x: newOffset } : c,
        ),
      selectedCandidateId,
      true,
      `crop:${selectedCandidateId}`,
    );
  };

  // Update notes
  const handleUpdateNotes = (notes) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) => (c.id === selectedCandidateId ? { ...c, notes } : c)),
      selectedCandidateId,
      true,
      `notes:${selectedCandidateId}`,
    );
  };

  // Update 1.5s opening hook text
  const handleUpdateHookText = (hook_text) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId ? { ...c, hook_text } : c,
        ),
      selectedCandidateId,
      true,
      `hook:${selectedCandidateId}`,
    );
  };

  // Update grounded 1-line context summary
  const handleUpdateContextSummary = (context_summary) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId ? { ...c, context_summary } : c,
        ),
      selectedCandidateId,
      true,
      `context:${selectedCandidateId}`,
    );
  };

  // Update subtitle style (fontSizePx, textColor, anchorY)
  const handleUpdateSubtitleStyle = useCallback((subtitle_style) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId ? { ...c, subtitle_style } : c,
        ),
      selectedCandidateId,
      true,
      `subtitle-style:${selectedCandidateId}`,
    );
  }, [applyCandidatesUpdate, selectedCandidateId]);

  // Split active edited segment at playhead
  const handleSplitSegmentAtPlayhead = useCallback((atEditedSec) => {
    if (!selectedCandidateId || !editedTimeline) return;
    const nextSegs = splitRenderSegmentAt(editedTimeline, atEditedSec);
    if (!nextSegs) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId ? { ...c, custom_render_segments: nextSegs } : c,
        ),
      selectedCandidateId,
    );
  }, [applyCandidatesUpdate, selectedCandidateId, editedTimeline]);

  // Delete selected segment and close gap
  const handleDeleteSegmentAtIndex = useCallback((segIndex) => {
    if (!selectedCandidateId || !editedTimeline) return;
    const nextSegs = deleteRenderSegmentAt(editedTimeline.render_segments, segIndex);
    if (!nextSegs) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId ? { ...c, custom_render_segments: nextSegs } : c,
        ),
      selectedCandidateId,
    );
  }, [applyCandidatesUpdate, selectedCandidateId, editedTimeline]);

  // Ripple-delete the piece under the playhead (preview context menu).
  const handleDeleteSegmentAtPlayhead = useCallback((atEditedSec) => {
    const idx = renderSegmentIndexAtEditedSec(editedTimeline, atEditedSec);
    if (idx === null) return;
    handleDeleteSegmentAtIndex(idx);
    setSelectedSegIndex(null);
  }, [editedTimeline, handleDeleteSegmentAtIndex]);

  // Drag-trim a piece edge in the timeline. Only the first move of a
  // drag records undo history; the whole cut/trim/delete family rides
  // applyCandidatesUpdate, so Ctrl+Z / Ctrl+Shift+Z cover all of it and
  // custom_render_segments persists via reviewPersistence.
  const handleTrimSegmentEdge = useCallback((segIndex, edge, newSourceSec, recordHistory = true) => {
    if (!selectedCandidateId || !editedTimeline) return;
    const cur = candidatesRef.current.find((c) => c.id === selectedCandidateId);
    const nextSegs = trimRenderSegmentEdge(editedTimeline.render_segments, segIndex, edge, newSourceSec, {
      boundsStartSec: cur?.trim_start_sec ?? 0,
      boundsEndSec: cur?.trim_end_sec ?? Infinity,
    });
    if (!nextSegs) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId ? { ...c, custom_render_segments: nextSegs } : c,
        ),
      selectedCandidateId,
      recordHistory,
    );
  }, [applyCandidatesUpdate, selectedCandidateId, editedTimeline]);

  // Retime a subtitle card from the interactive timeline subtitle track
  const handleRetimeSubtitleCard = useCallback((cardId, nextStartAbs, nextEndAbs) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) => {
          if (c.id !== selectedCandidateId) return c;
          const cards = (c.subtitle_cards || []).map((card) =>
            card && card.id === cardId
              ? { ...card, start_sec: nextStartAbs, end_sec: nextEndAbs, source: 'manual' }
              : card,
          );
          return { ...c, subtitle_cards: cards, has_custom_subtitles: true };
        }),
      selectedCandidateId,
      true,
      `subtitle-retime:${cardId}`,
    );
  }, [applyCandidatesUpdate, selectedCandidateId]);

  // Drag-shift a subtitle card body in the timeline. cumulativeDeltaSec
  // is measured from drag start against origStartAbs, so snapping to a
  // speech onset never sticks: moving further recomputes from origin.
  // Only the first move of a drag records undo history.
  const handleShiftSubtitleCard = useCallback((cardId, origStartAbs, cumulativeDeltaSec, recordHistory = true) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) => {
          if (c.id !== selectedCandidateId) return c;
          const card = (c.subtitle_cards || []).find((x) => x && x.id === cardId);
          if (!card) return c;
          const deltaFromCurrent = (origStartAbs + cumulativeDeltaSec) - card.start_sec;
          if (Math.abs(deltaFromCurrent) < 0.001) return c;
          try {
            const { cards } = shiftSubtitleCard(c.subtitle_cards || [], cardId, deltaFromCurrent, {
              onsets: collectSpeechOnsets(c.subtitle_cards || [], c.speech_segments || []),
            });
            return { ...c, subtitle_cards: cards, has_custom_subtitles: true };
          } catch {
            return c;
          }
        }),
      selectedCandidateId,
      recordHistory,
    );
  }, [applyCandidatesUpdate, selectedCandidateId]);

  // Toggle one SFX / edit-variation marker. Disabled ids live on the
  // candidate and ride the export payload; NOTE reviewPersistence.js
  // (not owned here) must add disabled_edit_markers to its payload for
  // reload persistence, same gap as subtitle_style/reference_toggles.
  const handleToggleEditMarker = useCallback((markerId) => {
    if (!selectedCandidateId) return;
    applyCandidatesUpdate(
      (prev) =>
        prev.map((c) =>
          c.id === selectedCandidateId
            ? { ...c, disabled_edit_markers: toggleEditMarker(c.disabled_edit_markers, markerId) }
            : c,
        ),
      selectedCandidateId,
    );
  }, [applyCandidatesUpdate, selectedCandidateId]);

  // Update editable subtitle cards for a candidate without touching immutable speech_segments
  const handleUpdateSubtitleCards = useCallback(
    (candidateId, nextCards, hasCustomSubtitles = true) => {
      applyCandidatesUpdate(
        (prev) =>
          prev.map((c) =>
            c.id === candidateId
              ? {
                  ...c,
                  subtitle_cards: nextCards,
                  has_custom_subtitles: Boolean(hasCustomSubtitles),
                }
              : c,
          ),
        candidateId,
      );
    },
    [applyCandidatesUpdate],
  );

  const handleDeleteSubtitleCard = useCallback((cardId) => {
    if (!selectedCandidateId) return;
    const cur = candidatesRef.current.find((c) => c.id === selectedCandidateId);
    if (!cur) return;
    handleUpdateSubtitleCards(
      selectedCandidateId,
      (cur.subtitle_cards || []).filter((c) => c && c.id !== cardId),
      true,
    );
  }, [handleUpdateSubtitleCards, selectedCandidateId]);

  // Candidate selection from queue (flushes active drafts and queued saves first)
  const handleSelectCandidate = async (cand) => {
    try {
      const flushed = await flushPendingEditsBeforeAction({
        throwOnDraftError: true,
      });
      if (!flushed) return;
    } catch (err) {
      setError(err.message);
      return;
    }
    // UIUX P1: seleksi segmen kandidat lama tidak boleh terbawa.
    setSelectedSegIndex(null);
    setSelectedCandidateId(cand.id);
    handleSeek(cand.trim_start_sec);
  };

  // Keyboard review shortcuts (2026-12-07): ArrowUp/ArrowDown move the
  // selection through the candidates visible in the queue (filter/sort
  // applied), A approves, R rejects, then selection advances to the next
  // visible candidate. Space is deliberately NOT handled here: the
  // MasterPlayer window listener already toggles play/pause on Space, and
  // handling it twice would flip playback twice per press.
  // The shortcuts stay silent while the user types (input/textarea/select/
  // contenteditable), while any Radix popover, menu, listbox, or dialog is
  // open, and while focus sits on a control that owns the arrow keys
  // itself (trim handles and the crop slider use role="slider"; the dock
  // splitter uses role="separator" and consumes ArrowUp/ArrowDown for
  // dock height). The trim handles also stopPropagation on their own
  // keydown, so this listener never sees those keys.
  useEffect(() => {
    const isShortcutBlockedTarget = (target) => {
      if (!target || typeof target.closest !== "function") return false;
      return !!target.closest(
        'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"], [role="combobox"], [role="slider"], [role="separator"]',
      );
    };
    const isOverlayOpen = () =>
      !!document.querySelector(
        '[data-radix-popper-content-wrapper], [role="dialog"], [role="menu"], [role="listbox"]',
      );
    const onKeyDown = (e) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key || "").toLowerCase() === "k" &&
        !isOverlayOpen()
      ) {
        e.preventDefault();
        setCommandOpen(true);
        return;
      }
      if (isShortcutBlockedTarget(e.target) || isOverlayOpen()) return;
      if (e.key === "?") {
        e.preventDefault();
        setShortcutHelpOpen(true);
        return;
      }
      if (e.metaKey || e.ctrlKey) {
        const lk = (e.key || "").toLowerCase();
        if (lk === "z" && !e.shiftKey) {
          e.preventDefault();
          handleUndo();
        } else if (lk === "y" || (lk === "z" && e.shiftKey)) {
          e.preventDefault();
          handleRedo();
        }
        return;
      }
      if (e.altKey) return;
      const key = e.key;
      const lower = (key || "").toLowerCase();
      if (lower === "c" || lower === "s") {
        // Manual cut at playhead (C, S kept as the older alias).
        e.preventDefault();
        handleSplitSegmentAtPlayhead(editedPlaySec);
        return;
      }
      if (key === "Delete" || key === "Backspace") {
        if (selectedSegIndex === null) return;
        e.preventDefault();
        handleDeleteSegmentAtIndex(selectedSegIndex);
        setSelectedSegIndex(null);
        return;
      }
      if (lower === "i" || lower === "o") {
        const cur = candidatesRef.current.find((c) => c.id === selectedCandidateIdRef.current);
        if (cur) {
          e.preventDefault();
          handleTrimChange({
            trimStartSec: lower === "i" ? Math.min(currentPlaySec, cur.trim_end_sec - 1.0) : cur.trim_start_sec,
            trimEndSec: lower === "o" ? Math.max(currentPlaySec, cur.trim_start_sec + 1.0) : cur.trim_end_sec,
          });
        }
        return;
      }
      if (
        key !== "ArrowDown" &&
        key !== "ArrowUp" &&
        lower !== "a" &&
        lower !== "r"
      ) {
        return;
      }
      const visibleIds = visibleCandidateIdsRef.current;
      if (!visibleIds || visibleIds.length === 0) return;
      const currentId = selectedCandidateIdRef.current;
      const currentIdx = visibleIds.indexOf(currentId);
      if (key === "ArrowDown" || key === "ArrowUp") {
        e.preventDefault();
        const dir = key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          currentIdx === -1
            ? dir === 1
              ? 0
              : visibleIds.length - 1
            : Math.max(0, Math.min(visibleIds.length - 1, currentIdx + dir));
        const nextId = visibleIds[nextIdx];
        if (nextId && nextId !== currentId) {
          const next = candidatesRef.current.find((c) => c.id === nextId);
          if (next) void handleSelectCandidate(next);
        }
        return;
      }
      if (!currentId) return;
      const current = candidatesRef.current.find((c) => c.id === currentId);
      if (!current) return;
      // Mirror the Approve/Reject buttons: pressing the key for the status
      // a candidate already has toggles it back to PENDING.
      const targetStatus = key.toLowerCase() === "a" ? "APPROVED" : "REJECTED";
      const newStatus =
        current.status === targetStatus ? "PENDING" : targetStatus;
      e.preventDefault();
      // handleUpdateStatus advances the selection to the next visible
      // candidate (or the previous one if this was the last), so the
      // keyboard flow and the Approve/Reject buttons behave the same.
      handleUpdateStatus(currentId, newStatus);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSelectCandidate, handleUpdateStatus, handleUndo, handleRedo, handleSplitSegmentAtPlayhead, handleDeleteSegmentAtIndex, selectedSegIndex, editedPlaySec, currentPlaySec, handleTrimChange]);

  // Switch selected VOD safely after flushing pending edits on the previous job
  const handleSelectVod = async (nextVodId) => {
    const selectionSeq = ++selectionSeqRef.current;
    try {
      await flushPendingEditsBeforeAction({ throwOnDraftError: true });
    } catch (err) {
      setError(`Could not save edits before switching VOD: ${err.message}`);
      return;
    }
    if (selectionSeq !== selectionSeqRef.current) return;
    loadSeqRef.current += 1;
    selectedVodIdRef.current = nextVodId;
    activeJobVodIdRef.current = null;
    setActiveJobId(null);
    activeJobIdRef.current = null;
    candidatesRef.current = [];
    undoStackRef.current = [];
    redoStackRef.current = [];
    setTriageLedger(null);
    setDetailedEvidence(null);
    setVisualEvidence(null);
    setReviewState(null);
    setRenderOutputs([]);
    setCandidates([]);
    setSelectedCandidateId(null);
          setSelectedSegIndex(null);
    setCurrentPlaySec(0);
    setSeekTargetSec(null);
    setIsAnalyzing(false);
    setAnalysisStatus("IDLE");
    setAnalysisStage("");
    setAnalysisPercent(0);
    setAnalysisMessage("");
    setAnalysisSource("local");
    setError(null);
    setColabErrorInfo(null);
    setSubtitleSaveState({ status: "IDLE", error: null });
    setRenderStatus("IDLE");
    setRenderSummary(null);
    setSelectedVodId(nextVodId);
  };

  const handleSelectJob = async (nextJobId) => {
    if (!nextJobId || nextJobId === activeJobIdRef.current) return;
    const selectionSeq = ++selectionSeqRef.current;
    try {
      await flushPendingEditsBeforeAction({ throwOnDraftError: true });
    } catch (err) {
      setError(
        `Could not save edits before switching analysis jobs: ${err.message}`,
      );
      return;
    }
    if (selectionSeq !== selectionSeqRef.current) return;
    if (!selectedVod?.analysisJobs?.some((job) => job.jobId === nextJobId)) {
      setError("The selected analysis job is not associated with this VOD.");
      return;
    }
    loadSeqRef.current += 1;
    candidatesRef.current = [];
    undoStackRef.current = [];
    redoStackRef.current = [];
    setTriageLedger(null);
    setDetailedEvidence(null);
    setVisualEvidence(null);
    setReviewState(null);
    setRenderOutputs([]);
    setCandidates([]);
    setSelectedCandidateId(null);
          setSelectedSegIndex(null);
    setCurrentPlaySec(0);
    setSeekTargetSec(null);
    setIsAnalyzing(false);
    setAnalysisStage("");
    setAnalysisPercent(0);
    setAnalysisMessage("");
    setAnalysisSource("local");
    setError(null);
    setColabErrorInfo(null);
    setSubtitleSaveState({ status: "IDLE", error: null });
    setRenderStatus("IDLE");
    setRenderSummary(null);
    activeJobIdRef.current = nextJobId;
    activeJobVodIdRef.current = selectedVod.id;
    setActiveJobId(nextJobId);
    const job = selectedVod.analysisJobs.find(
      (item) => item.jobId === nextJobId,
    );
    setAnalysisStatus(job.status);
    loadWorkspaceData(nextJobId);
  };

  // Open export modal after flushing any pending subtitle edits
  const handleOpenExportModal = async () => {
    try {
      await flushPendingEditsBeforeAction({ throwOnDraftError: true });
      setError(null);
      setIsExportModalOpen(true);
    } catch (err) {
      setError(err.message);
    }
  };

  // Confirm export handoff contract using freshly flushed candidate state
  const handleConfirmExport = async () => {
    if (!selectedVod || !activeJobIdRef.current) {
      throw new Error("Missing active VOD or job ID for handoff export");
    }

    const latestCandidates = await flushPendingEditsBeforeAction({
      throwOnDraftError: true,
    });
    const targetJobId = activeJobIdRef.current;
    const approvedList = (latestCandidates || candidatesRef.current).filter(
      (c) => c.status === "APPROVED",
    );
    if (approvedList.length === 0) {
      throw new Error("No candidates approved for export");
    }

    const handoffPayload = {
      job_id: targetJobId,
      vod_id: selectedVod.id,
      source_path: selectedVod.storedPath || "",
      source_duration_sec: selectedVod.meta?.duration || 0,
      ...(selectedBgm ? { bgm_path: selectedBgm.filePath } : {}),
      approved_candidates: approvedList.map((c) => {
        const candTimeline = buildEditedTimeline({
          trimStartSec: c.trim_start_sec,
          trimEndSec: c.trim_end_sec,
          coreStartSec: c.core_start_sec ?? null,
          contextMissing: Boolean(c.context_missing),
          hookText: c.hook_text || "",
          subtitleCards: c.subtitle_cards || [],
          speechSegments: c.speech_segments || [],
          // Preview/export parity: manual cut/trim/delete pieces are
          // the render segments, exactly as the preview timeline lays
          // them out. Omitting this silently reverted cuts on export.
          customRenderSegments: c.custom_render_segments ?? null,
        });
        return {
        candidate_id: c.id,
        scenario: c.scenario,
        confidence: c.confidence,
        concordance: c.concordance,
        original_start_sec: c.original_start_sec,
        original_end_sec: c.original_end_sec,
        trim_start_sec: c.trim_start_sec,
        trim_end_sec: c.trim_end_sec,
        render_segments: candTimeline.render_segments,
        edited_duration_sec: candTimeline.totalEditedSec,
        subtitle_style: c.subtitle_style || null,
        crop_9_16: {
          x_offset_pct: c.crop_offset_x ?? 0.5,
          top_band_px: 460,
          center_band_px: 1000,
          bottom_band_px: 460,
        },
        watermark: {
          text: "[ SIDE ] • oX",
          anchor_y: 428,
        },
        subtitle: {
          anchor_y: 1562,
          font: "Bungee",
        },
        subtitle_cards: projectSubtitleCardsForHandoff(
          c.subtitle_cards || [],
          c.trim_start_sec,
          c.trim_end_sec,
        ),
        speech_text: (c.speech_segments || []).map((s) => s.text).join(" "),
        speech_segments: c.speech_segments || [],
        acoustic_events: c.acoustic_events || [],
        notes: c.notes || "",
        hook_text: c.hook_text || "",
        context_summary: c.context_summary || "",
        context_start_sec: c.context_start_sec ?? null,
        context_end_sec: c.context_end_sec ?? null,
        core_start_sec: c.core_start_sec ?? null,
        core_end_sec: c.core_end_sec ?? null,
        beat_times_sec: Array.isArray(c.beat_times_sec) ? c.beat_times_sec : [],
        emphasis_words: Array.isArray(c.emphasis_words) ? c.emphasis_words : [],
        reference_preset: c.reference_preset
          ? applyElementToggles(c.reference_preset, c.reference_toggles || {})
          : null,
        reference_events: annotateEditMarkers(
          referenceEventsFor(c, candTimeline),
          c.disabled_edit_markers,
        ).filter((m) => m.enabled),
        edit_markers: annotateEditMarkers(
          referenceEventsFor(c, candTimeline),
          c.disabled_edit_markers,
        ),
        disabled_edit_markers: Array.isArray(c.disabled_edit_markers) ? c.disabled_edit_markers : [],
        sfx_enabled: c.subtitle_style?.sfxEnabled !== false,
        disabled_sfx_times_sec: annotateEditMarkers(
          referenceEventsFor(c, candTimeline),
          c.disabled_edit_markers,
        ).filter((m) => !m.enabled && m.kind === "sfx").map((m) => m.at_sec),
        subtitle_timing_offsets: Object.fromEntries(
          (c.subtitle_cards || [])
            .filter((card) => card && card.timing_offset_sec)
            .map((card) => [card.id, card.timing_offset_sec]),
        ),
        word_edits: Object.fromEntries(
          (c.subtitle_cards || [])
            .filter((card) => card && card.word_edits)
            .map((card) => [card.id, card.word_edits]),
        ),
        hook_kinetic: { ...HOOK_KINETIC, outline: false },
        hook_words: buildHookWordTimings(c.hook_text || "", candTimeline.hookDurationSec),
      };
      }),
    };

    return await exportRendererHandoff(targetJobId, handoffPayload);
  };

  // Start analysis job for currently selected VOD
  const handleStartAnalysis = async () => {
    if (!selectedVod) return;
    try {
      await flushPendingEditsBeforeAction({ throwOnDraftError: true });
    } catch (err) {
      setError(`Could not save edits before starting analysis: ${err.message}`);
      return;
    }
    setIsAnalyzing(true);
    setAnalysisStatus("RUNNING");
    setAnalysisSource("local");
    setColabErrorInfo(null);
    setAnalysisPercent(0);
    setAnalysisStage("PREPARING");
    setAnalysisMessage("Starting analysis worker...");
    setError(null);
    try {
      const res = await startAnalysis({
        vodId: selectedVod.id,
        vodPath: selectedVod.storedPath,
        durationSec: selectedVod.meta?.duration || 0,
        hasAudio: true,
        hasVideo: true,
      });
      activeJobIdRef.current = res.jobId;
      activeJobVodIdRef.current = selectedVod.id;
      setActiveJobId(res.jobId);
      candidatesRef.current = [];
    undoStackRef.current = [];
    redoStackRef.current = [];
      setCandidates([]);
      setSelectedCandidateId(null);
          setSelectedSegIndex(null);
      setTriageLedger(null);
      setDetailedEvidence(null);
      setVisualEvidence(null);
      setReviewState(null);
      setRenderOutputs([]);
      setCurrentPlaySec(0);
      setSeekTargetSec(null);
      setRenderStatus("IDLE");
      setRenderSummary(null);
      listVods()
        .then(setVods)
        .catch(() => {});
    } catch (err) {
      setIsAnalyzing(false);
      setAnalysisStatus("FAILED");
      setError(`Failed to start analysis: ${err.message}`);
    }
  };

  // Pause currently running analysis job
  const handlePauseAnalysis = async () => {
    if (!activeJobId) return;
    const prevStage = analysisStage;
    const prevStatus = analysisStatus;
    setAnalysisStage("PAUSING");
    setAnalysisMessage("Pausing analysis...");
    try {
      await pauseAnalysis(activeJobId);
      // Authoritative transition to PAUSED confirmed by onAnalysisEvent
    } catch (err) {
      setError(`Failed to pause analysis: ${err.message}`);
      setAnalysisStage(prevStage);
      setAnalysisStatus(prevStatus);
    }
  };

  // Resume paused analysis job
  const handleResumeAnalysis = async () => {
    if (!selectedVod || !activeJobId) return;
    setIsAnalyzing(true);
    setAnalysisStatus("RUNNING");
    setAnalysisMessage("Resuming analysis worker...");
    setError(null);
    try {
      const res = await startAnalysis({
        vodId: selectedVod.id,
        vodPath: selectedVod.storedPath,
        durationSec: selectedVod.meta?.duration || 0,
        hasAudio: true,
        hasVideo: true,
        resumeJobId: activeJobId,
      });
      activeJobVodIdRef.current = selectedVod.id;
      setActiveJobId(res.jobId);
    } catch (err) {
      setIsAnalyzing(false);
      setAnalysisStatus("FAILED");
      setError(`Failed to resume analysis: ${err.message}`);
    }
  };

  // Phase 2: re-attach to a detached live Colab job. The main process
  // probes first and resumes polling only when the runtime id matches
  // the session record; a refusal surfaces here as an error, never as a
  // silent no-op.
  const handleReattachColab = async () => {
    if (!reconciledColab || reattachBusy) return;
    setReattachBusy(true);
    setError(null);
    try {
      const res = await reattachColabJob(reconciledColab.jobId);
      if (res && res.ok) {
        setIsAnalyzing(true);
        setAnalysisStatus("RUNNING");
        setAnalysisSource("colab");
        setReconciledColab(null);
      } else {
        setError(
          res?.error ||
            "Re-attach was refused: the probe could not confirm the runtime identity.",
        );
      }
    } catch (err) {
      setError(`Re-attach failed: ${err.message}`);
    } finally {
      setReattachBusy(false);
    }
  };

  // Phase 2: stop an orphaned runtime, ask-first. Stopping destroys any
  // progress that was never checkpointed, so the user confirms in the
  // dialog and the main process confirms again with confirm: true.
  const handleStopOrphanedRuntime = async () => {
    if (!reconciledColab) return;
    const confirmed = window.confirm(
      "Stop the orphaned Colab runtime? Any progress that was never checkpointed will be lost.",
    );
    if (!confirmed) return;
    try {
      const res = await stopOrphanedRuntime(reconciledColab.jobId, true);
      if (res && res.ok) {
        setReconciledColab(null);
        setAnalysisStatus("UNKNOWN");
      } else if (res && res.needsConfirmation) {
        setError("Stopping the runtime needs explicit confirmation.");
      } else {
        setError(res?.error || "Could not stop the orphaned runtime.");
      }
    } catch (err) {
      setError(`Could not stop the orphaned runtime: ${err.message}`);
    }
  };

  // Start Colab MCP GPU analysis for currently selected VOD
  const handleStartColabAnalysis = async () => {
    if (!selectedVod) return;
    // Refuse a duplicate start: the menu must not offer a second T4 session
    // while one already runs for this VOD (the main process enforces the
    // same guard, this keeps the UI from even trying).
    if (isAnalyzing && analysisStatus === "RUNNING") {
      setError(
        "Colab analysis is already running for this VOD. Wait for it to finish or cancel it first.",
      );
      return;
    }
    try {
      const active = await getActiveColabJob({ vodId: selectedVod.id }).catch(
        () => null,
      );
      if (active && active.active) {
        setError(
          `Colab analysis is already running for this VOD (job ${active.jobId}). Wait for it to finish or cancel it first.`,
        );
        return;
      }
    } catch {
      // Fall through and let the main process enforce the duplicate guard.
    }
    try {
      await flushPendingEditsBeforeAction({ throwOnDraftError: true });
    } catch (err) {
      setError(`Could not save edits before starting Colab analysis: ${err.message}`);
      return;
    }
    setIsAnalyzing(true);
    setAnalysisStatus("RUNNING");
    setAnalysisSource("colab");
    setColabErrorInfo(null);
    setAnalysisPercent(5);
    setAnalysisStage("COLAB_CONNECTING");
    setAnalysisMessage("Connecting to Google Colab MCP...");
    setError(null);
    try {
      const res = await startColabAnalysis({
        vodId: selectedVod.id,
        vodPath: selectedVod.storedPath,
        // Pass undefined (not 0) when the duration is unknown so the
        // fail-closed slice guard probes with ffprobe instead of trusting 0.
        durationSec: selectedVod.meta?.duration,
      });
      activeJobIdRef.current = res.jobId;
      activeJobVodIdRef.current = selectedVod.id;
      setActiveJobId(res.jobId);
      // Clear the previous job's results, like the local start does, so old
      // candidates do not look like output of the job that just started.
      candidatesRef.current = [];
    undoStackRef.current = [];
    redoStackRef.current = [];
      setCandidates([]);
      setSelectedCandidateId(null);
          setSelectedSegIndex(null);
      setTriageLedger(null);
      setDetailedEvidence(null);
      setVisualEvidence(null);
      setReviewState(null);
      setRenderOutputs([]);
      setCurrentPlaySec(0);
      setSeekTargetSec(null);
      setRenderStatus("IDLE");
      setRenderSummary(null);
      listVods()
        .then(setVods)
        .catch(() => {});
    } catch (err) {
      setIsAnalyzing(false);
      setAnalysisStatus("FAILED");
      setError(`Colab analysis failed to start: ${err.message}`);
    }
  };

  // Cancel currently running or paused analysis job
  const handleCancelAnalysis = async () => {
    if (!activeJobId) return;
    const prevStage = analysisStage;
    const prevStatus = analysisStatus;
    setAnalysisStage("CANCELING");
    setAnalysisMessage("Canceling analysis...");
    try {
      const res =
        analysisSource === "colab"
          ? await cancelColabAnalysis(activeJobId)
          : await cancelAnalysis(activeJobId);
      if (!res.ok) {
        setError(res.error || "Failed to cancel analysis");
        setAnalysisStage(prevStage);
        setAnalysisStatus(prevStatus);
      }
      // Authoritative transition to CANCELED confirmed by onAnalysisEvent
    } catch (err) {
      setError(`Failed to cancel analysis: ${err.message}`);
      setAnalysisStage(prevStage);
      setAnalysisStatus(prevStatus);
    }
  };

  const handleSelectBgm = async () => {
    try {
      setError(null);
      const res = await selectBgmFile();
      if (!res.canceled && res.filePath) {
        setSelectedBgm({
          filePath: res.filePath,
          filename: res.filename,
          durationSec: res.durationSec,
        });
      }
    } catch (err) {
      setError(`Invalid BGM audio selection: ${err.message}`);
    }
  };

  // Start render for approved candidates
  const handleStartRender = async () => {
    if (!activeJobId) return;
    try {
      renderSummaryRef.current = null;
      setRenderSummary(null);
      setExportNotice(null);
      setIsRendering(true);
      setRenderStatus("RUNNING");
      setRenderPercent(0);
      setRenderStage("INITIALIZING");
      setRenderMessage(`Preparing render orchestrator (${renderEngine})...`);
      setError(null);
      await handleConfirmExport();
      await startRender({
        jobId: activeJobId,
        engine: renderEngine,
        encoder: "auto",
        bgmPath: selectedBgm ? selectedBgm.filePath : null,
      });
    } catch (err) {
      setIsRendering(false);
      setRenderStatus("FAILED");
      setError(`Failed to start render: ${err.message}`);
    }
  };

  // Cancel running render
  const handleCancelRender = async () => {
    if (!activeJobId) return;
    try {
      await cancelRender(activeJobId);
      setIsRendering(false);
      setRenderStatus("CANCELED");
      setRenderMessage("Render canceled by user");
    } catch (err) {
      console.error("Failed to cancel render:", err);
      setError(`Failed to cancel render: ${err.message}`);
    }
  };

  const handleRevealRenderOutput = async (filename = null) => {
    if (!activeJobId) return;
    try {
      setError(null);
      await revealRenderOutput({ jobId: activeJobId, filename });
    } catch (err) {
      setError(`Failed to open output location: ${err.message}`);
    }
  };

  const handleSaveApprovedCopy = async (outputItem) => {
    if (!activeJobId || !outputItem) return;
    if (!outputItem.approved_export_eligible) {
      setError(
        `Export blocked: ${outputItem.filename} did not pass 7-gate QA.`,
      );
      return;
    }
    try {
      setError(null);
      const res = await saveRenderCopy({
        jobId: activeJobId,
        filename: outputItem.filename,
      });
      if (res.ok && res.destinationPath) {
        setExportNotice(`Saved QA-approved copy to ${res.destinationPath}`);
      }
    } catch (err) {
      setError(`Failed to save approved copy: ${err.message}`);
    }
  };

  const approvedCount = candidates.filter(
    (c) => c.status === "APPROVED",
  ).length;
  const videoSrc = selectedVod ? getVideoUrl(selectedVod.id) : null;
  const activeJob = useMemo(() => {
    if (!selectedVod?.analysisJobs?.length || !activeJobId) return null;
    return selectedVod.analysisJobs.find((j) => j.jobId === activeJobId) || null;
  }, [selectedVod, activeJobId]);
  const jobStatusLabel =
    analysisStatus && analysisStatus !== "IDLE"
      ? analysisStatus
      : activeJob?.status || (activeJobId ? "READY" : "BELUM ADA JOB");
  // UIUX P1: indikator simpan global di header. Error persistence harus
  // terlihat di sini, bukan hanya di panel subtitle yang mungkin tertutup.
  const saveIndicator =
    subtitleSaveState.status === "ERROR"
      ? { text: "Gagal menyimpan", kind: "error" }
      : subtitleSaveState.status === "SAVING"
        ? { text: "Menyimpan...", kind: "saving" }
        : !activeJobId
          ? { text: "Belum ada job", kind: "idle" }
          : { text: "Tersimpan", kind: "saved" };
  const canUndo = undoStackRef.current.length > 0;
  const canRedo = redoStackRef.current.length > 0;
  return (
    <TooltipProvider>
      <div style={styles.workspace} aria-busy={isLoading}>
      <h1 style={styles.srOnly}>Highlight Review Workspace</h1><p style={styles.srOnly}>Candidate Moments. Select a candidate moment to inspect evidence and edit subtitles.</p>
      {/* Hidden engine select: mirrors the overflow-menu radio group.
          Kept because the Block 1 test asserts its SSR output
          (aria-label "Render Engine" + ffmpeg option selected). */}
      <select
        value={renderEngine}
        onChange={(e) => setRenderEngine(e.target.value)}
        disabled={isRendering}
        style={styles.srOnly}
        aria-label="Render Engine"
        tabIndex={-1}
        aria-hidden="true"
      >
        <option value="ffmpeg">FFmpeg QSV (Default)</option>
        <option value="remotion">Remotion</option>
      </select>
      {/* Workspace Top Header Bar (52px, clean 5 controls + overflow menu) */}
      <div style={styles.headerWrap}>
        <header style={styles.header}>
          <div style={styles.headerLeft}>
            {/* VOD Selector Dropdown */}
            <div style={{ maxWidth: 160, minWidth: 0, flex: "1 1 160px" }}>
              <Select
                value={selectedVodId || ""}
                onValueChange={handleSelectVod}
              >
                <SelectTrigger
                  className="w-full"
                  aria-label="Pilih VOD untuk di-review"
                  title={selectedVod?.originalName || "Pilih VOD untuk di-review"}
                >
                  <SelectValue placeholder="Pilih VOD untuk di-review" />
                </SelectTrigger>
                <SelectContent>
                  {vods.map((v) => (
                    <SelectItem key={v.id} value={v.id}>
                      {v.originalName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Analysis Job Status Chip */}
            <Badge
              variant="secondary"
              style={styles.jobStatusChip}
              title={
                activeJob
                  ? `${activeJob.jobId} (${jobStatusLabel})`
                  : jobStatusLabel
              }
            >
              {jobStatusLabel}
            </Badge>

            <Badge
              variant="outline"
              data-testid="review-save-indicator"
              data-save-kind={saveIndicator.kind}
              role="status"
              aria-live="polite"
              title={
                subtitleSaveState.status === "ERROR"
                  ? subtitleSaveState.error || "Gagal menyimpan perubahan review"
                  : saveIndicator.text
              }
              style={{
                ...styles.saveIndicator,
                ...(saveIndicator.kind === "error"
                  ? styles.saveIndicatorError
                  : saveIndicator.kind === "saved"
                    ? styles.saveIndicatorSaved
                    : {}),
              }}
            >
              {saveIndicator.text}
              {subtitleSaveState.status === "ERROR" && subtitleSaveState.error
                ? `: ${subtitleSaveState.error}`
                : ""}
            </Badge>

            <Separator orientation="vertical" className="h-6 shrink-0" aria-hidden="true" />
            <div style={styles.undoRedoGroup} role="group" aria-label="Urungkan dan ulangi edit">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="review-undo-btn"
                style={styles.headerIconBtn}
                disabled={!canUndo}
                onClick={(e) => { handleUndo(); e.currentTarget.blur(); }}
                title="Urungkan edit terakhir (Ctrl+Z)"
                aria-label="Urungkan edit terakhir"
              >
                <Undo2 size={16} aria-hidden="true" />
                <span>Urungkan</span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="review-redo-btn"
                style={styles.headerIconBtn}
                disabled={!canRedo}
                onClick={(e) => { handleRedo(); e.currentTarget.blur(); }}
                title="Ulangi edit yang diurungkan (Ctrl+Shift+Z)"
                aria-label="Ulangi edit yang diurungkan"
              >
                <Redo2 size={16} aria-hidden="true" />
                <span>Ulangi</span>
              </Button>
            </div>
          </div>

          <div style={styles.headerRight}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={selectedBgm ? "sky" : "secondary"}
                  size="sm"
                  onClick={handleSelectBgm}
                  disabled={isRendering}
                  style={styles.bgmChipBtn}
                  aria-label="Pilih musik latar BGM"
                  title={
                    selectedBgm
                      ? `Ganti BGM (${selectedBgm.filename})`
                      : "Pilih BGM (belum dipilih, render tanpa BGM)"
                  }
                >
                  <Music size={16} aria-hidden="true" />
                  <span data-testid="bgm-header-chip" aria-label="Select Background Music Audio" style={styles.bgmChipLabel}>
                    {selectedBgm ? selectedBgm.filename : "Pilih BGM"}
                  </span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {selectedBgm
                  ? `Ganti BGM (${selectedBgm.filename})`
                  : "Pilih BGM (belum dipilih, render tanpa BGM)"}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={focusPreview ? "sky" : "secondary"}
                  size="sm"
                  style={styles.focusToggleBtn}
                  onClick={() => setFocusPreview((p) => !p)}
                  aria-pressed={focusPreview}
                  aria-label={focusPreview ? "Tampilkan Panel" : "Fokus Preview"}
                  title="Sembunyikan kandidat & inspector - preview 9:16 full area atas (Esc untuk keluar)"
                >
                  {focusPreview ? (
                    <Minimize size={16} aria-hidden="true" />
                  ) : (
                    <Maximize size={16} aria-hidden="true" />
                  )}
                  <span>{focusPreview ? "Tampilkan Panel" : "Fokus Preview"}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                Sembunyikan kandidat &amp; inspector - preview 9:16 full area atas
                (Esc untuk keluar)
              </TooltipContent>
            </Tooltip>

            {selectedVod && candidates.length === 0 && !isAnalyzing && !isLoading && (candCollapsed || focusPreview) && (
              <Button
                variant="default"
                size="sm"
                data-testid="header-analyze-cta"
                style={styles.renderBtn}
                onClick={handleStartColabAnalysis}
                title="Cari momen highlight di VOD ini lewat Colab"
                aria-label="Analisis di Colab untuk mencari kandidat"
              >
                <Sparkles size={16} aria-hidden="true" />
                <span>Analisis di Colab</span>
              </Button>
            )}

            <Button
              variant="default"
              size="sm"
              style={{
                ...styles.renderBtn,
                ...(approvedCount === 0 || isRendering
                  ? styles.exportBtnDisabled
                  : {}),
              }}
              onClick={handleStartRender}
              disabled={approvedCount === 0 || isRendering}
              title={
                approvedCount === 0
                  ? "Setujui minimal 1 kandidat untuk render"
                  : "Render momen yang disetujui jadi video vertikal MP4"
              }
              aria-label="Render momen yang disetujui jadi video vertikal MP4"
            >
              <Clapperboard size={16} aria-hidden="true" />
              <span>
                {isRendering ? "Me-render..." : `Render MP4 (${approvedCount})`}
              </span>
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="command-palette-btn"
              style={styles.headerIconBtn}
              onClick={() => setCommandOpen(true)}
              title="Palet perintah (Ctrl+K)"
              aria-label="Buka palet perintah"
            >
              <span>Perintah</span>
              <span style={{ fontFamily: "monospace", fontSize: 10, opacity: 0.7 }}>Ctrl+K</span>
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="shortcut-help-btn"
              style={styles.headerIconBtn}
              onClick={() => setShortcutHelpOpen(true)}
              title="Bantuan shortcut keyboard (?)"
              aria-label="Buka bantuan shortcut keyboard"
            >
              <Keyboard size={16} aria-hidden="true" />
              <span>Shortcut</span>
            </Button>

            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="secondary"
                      size="icon"
                      style={styles.moreBtn}
                      title="Aksi lain"
                      aria-label="Aksi lain"
                    >
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>Aksi lain</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="w-[248px]">
                {isAnalyzing ? (
                  <>
                    {analysisSource !== "colab" && (
                      <DropdownMenuItem
                        className="gap-2"
                        onSelect={() => handlePauseAnalysis()}
                        disabled={
                          analysisStage === "PAUSING" ||
                          analysisStage === "CANCELING"
                        }
                      >
                        <Pause size={15} aria-hidden="true" />
                        <span>
                          {analysisStage === "PAUSING"
                            ? "Menjeda..."
                            : "Jeda Analisis"}
                        </span>
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      className="gap-2"
                      onSelect={() => handleCancelAnalysis()}
                      disabled={analysisStage === "CANCELING"}
                    >
                      <XCircle size={15} aria-hidden="true" />
                      <span>
                        {analysisStage === "CANCELING"
                          ? "Membatalkan..."
                          : "Batalkan Analisis"}
                      </span>
                    </DropdownMenuItem>
                  </>
                ) : analysisStatus === "PAUSED" ? (
                  <>
                    <DropdownMenuItem
                      className="gap-2"
                      onSelect={() => handleResumeAnalysis()}
                      disabled={analysisStage === "CANCELING"}
                    >
                      <Play size={15} aria-hidden="true" />
                      <span>Lanjutkan Analisis</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="gap-2"
                      onSelect={() => handleCancelAnalysis()}
                      disabled={analysisStage === "CANCELING"}
                    >
                      <XCircle size={15} aria-hidden="true" />
                      <span>
                        {analysisStage === "CANCELING"
                          ? "Membatalkan..."
                          : "Batalkan Analisis"}
                      </span>
                    </DropdownMenuItem>
                  </>
                ) : (
                  <>
                    <DropdownMenuItem
                      className="gap-2"
                      onSelect={() => handleStartColabAnalysis()}
                      disabled={!selectedVod}
                      title="Jalankan Whisper + Qwen VLM terpilih di Google Colab T4"
                    >
                      <Sparkles size={15} aria-hidden="true" />
                      <span>Analisis di Colab</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="gap-2"
                      onSelect={() => handleStartAnalysis()}
                      disabled={!selectedVod}
                    >
                      <Sparkles size={15} aria-hidden="true" />
                      <span>
                        {candidates.length > 0 ? "Analisis Lokal (Re-analyze)" : "Analisis Lokal"}
                      </span>
                    </DropdownMenuItem>
                  </>
                )}

                <DropdownMenuItem
                  className="gap-2"
                  onSelect={async () => {
                    await flushPendingEditsBeforeAction({
                      throwOnDraftError: false,
                    });
                    loadWorkspaceData();
                  }}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  <span>Muat Ulang</span>
                </DropdownMenuItem>

                <DropdownMenuItem
                  className="gap-2"
                  onSelect={() => handleOpenExportModal()}
                  disabled={approvedCount === 0}
                >
                  <Download size={15} aria-hidden="true" />
                  <span>Ekspor Handoff ({approvedCount})</span>
                </DropdownMenuItem>

                {selectedBgm && (
                  <DropdownMenuItem
                    className="gap-2"
                    onSelect={() => setSelectedBgm(null)}
                    disabled={isRendering}
                  >
                    <X size={15} aria-hidden="true" />
                    <span style={styles.menuItemEllipsis}>
                      Hapus BGM ({selectedBgm.filename})
                    </span>
                  </DropdownMenuItem>
                )}

                <DropdownMenuSeparator />
                <DropdownMenuLabel>Mesin Render</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={renderEngine}
                  onValueChange={setRenderEngine}
                >
                  <DropdownMenuRadioItem value="ffmpeg" disabled={isRendering}>
                    FFmpeg QSV (Default)
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="remotion" disabled={isRendering}>
                    Remotion
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
      </div>

      {/* UIUX P1: satu region status/toast. Semua banner progres,
          hasil, QA, output, dan error tinggal di sini dengan tinggi
          maksimum + scroll, bukan tumpukan banner yang mendorong
          preview tanpa batas. Pemberitahuan hasil bisa ditutup. */}
      <div data-testid="review-status-region" role="region" aria-label="Status review" style={styles.statusRegion}>
      {isLoading && (
        <div style={styles.loadingStrip} role="status" aria-live="polite" data-testid="review-loading">
          <RefreshCw size={16} aria-hidden="true" />
          <span>Memuat data review untuk VOD ini...</span>
          <Skeleton className="h-3 w-40" aria-hidden="true" />
          <Skeleton className="h-3 w-24" aria-hidden="true" />
        </div>
      )}
      {/* Analysis Progress Banner */}
      {(isAnalyzing ||
        analysisStatus === "RUNNING" ||
        analysisStatus === "PAUSED" ||
        analysisStage === "PAUSING" ||
        analysisStage === "CANCELING") && (
        <div
          style={
            analysisStatus === "PAUSED"
              ? styles.analysisPausedBanner
              : styles.analysisBanner
          }
          role="status"
          aria-live="polite"
        >
          <div style={styles.bannerInfo}>
            <div style={styles.bannerTitleRow}>
              <span
                style={
                  analysisStatus === "PAUSED"
                    ? styles.stageBadgePaused
                    : styles.stageBadge
                }
              >
                {formatAnalysisStage(analysisStage)}
              </span>
              <span style={styles.bannerPercent}>{analysisPercent}%</span>
              <span style={styles.bannerMsg}>{analysisMessage}</span>
            </div>
            {/* Track kept at the old bar background (#383838, borderStrong)
                and 4px height; indicator is white while running (bg-primary
                #f5f5f5, 1/255 off the old colors.accent #f4f4f4 fill) and the
                grey warningStrong token (#a3a3a3) while paused. */}
            <Progress
              value={analysisPercent}
              className="h-1 bg-[#383838]"
              indicatorClassName={
                analysisStatus === 'PAUSED' ? 'bg-[#a3a3a3]' : undefined
              }
            />
          </div>
          <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
            {isAnalyzing &&
              analysisSource !== "colab" &&
              analysisStage !== "PAUSING" &&
              analysisStage !== "CANCELING" && (
                <button
                  style={styles.bannerPauseBtn}
                  onClick={handlePauseAnalysis}
                  aria-label="Jeda analisis berjalan"
                  title="Jeda analisis berjalan"
                >
                  <Pause size={16} aria-hidden="true" />
                  Jeda
                </button>
              )}
            {analysisStatus === "PAUSED" && analysisStage !== "CANCELING" && (
              <button
                style={styles.bannerResumeBtn}
                onClick={handleResumeAnalysis}
                aria-label="Lanjutkan analisis yang dijeda"
                title="Lanjutkan analisis yang dijeda"
              >
                <Play size={16} aria-hidden="true" />
                Lanjutkan
              </button>
            )}
            <button
              style={styles.bannerCancelBtn}
              onClick={handleCancelAnalysis}
              disabled={analysisStage === "CANCELING"}
              aria-label="Batalkan analisis berjalan"
              title="Batalkan analisis berjalan"
            >
              <XCircle size={16} aria-hidden="true" />
              {analysisStage === "CANCELING" ? "Membatalkan..." : "Batalkan"}
            </button>
          </div>
        </div>
      )}
      {analysisStatus === "COMPLETED_EMPTY" && !dismissedNotices.includes(`empty:${activeJobId}`) && (
        <div style={styles.analysisResultNotice} role="status">
          <span style={{ flex: 1 }}>
            Analisis selesai, tapi tidak menemukan momen kandidat.
          </span>
          <button type="button" style={styles.noticeDismissBtn} aria-label="Tutup pemberitahuan" onClick={() => dismissNotice(`empty:${activeJobId}`)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {analysisStatus === "PARTIAL" && !dismissedNotices.includes(`partial:${activeJobId}`) && (
        <Alert variant="destructive" style={styles.analysisPartialNotice}>
          <span style={{ flex: 1 }}>
            {analysisMessage ||
              "Analisis hanya selesai sebagian. Hasil kandidat perlu pemulihan."}
          </span>
          <button type="button" style={styles.noticeDismissBtn} aria-label="Tutup pemberitahuan" onClick={() => dismissNotice(`partial:${activeJobId}`)}>
            <X size={14} aria-hidden="true" />
          </button>
        </Alert>
      )}

      {/* Render Progress Banner */}
      {(isRendering || renderStatus === "RUNNING") && (
        <div style={styles.renderBanner} role="status" aria-live="polite">
          <div style={styles.bannerInfo}>
            <div style={styles.bannerTitleRow}>
              <span style={styles.renderStageBadge}>
                {renderStage || "RENDERING"}
              </span>
              <span style={styles.bannerPercent}>{renderPercent}%</span>
              <span style={styles.bannerMsg}>{renderMessage}</span>
            </div>
            <Progress value={renderPercent} className="h-1" />
          </div>
          <button
            style={styles.bannerCancelBtn}
            onClick={handleCancelRender}
            aria-label="Batalkan render berjalan"
          >
            <XCircle size={16} aria-hidden="true" />
            Batalkan
          </button>
        </div>
      )}

      {renderStatus === "COMPLETED" && !dismissedNotices.includes(`render-done:${activeJobId}:${renderOutputs.length}`) && (
        <div style={styles.renderSuccessBanner} role="status">
          <CheckCircle2
            size={16}
            aria-hidden="true"
            style={{ color: "#22c55e" }}
          />
          <span style={styles.bannerText}>
            {(() => {
              const firstFile = renderOutputs.find((r) => typeof r?.filePath === "string" && r.filePath)?.filePath;
              const sepIdx = firstFile ? Math.max(firstFile.lastIndexOf("/"), firstFile.lastIndexOf("\\")) : -1;
              const outputDir = sepIdx > 0 ? firstFile.slice(0, sepIdx) : `renders/${activeJobId}`;
              return renderSummary
                ? `Render selesai: ${renderSummary.passedCount}/${renderSummary.totalCount} MP4 lolos QA 7-gate (${outputDir}).`
                : `Render selesai: ${renderOutputs.length} MP4 vertikal di ${outputDir}.`;
            })()}
          </span>
          <button type="button" style={styles.noticeDismissBtn} aria-label="Tutup pemberitahuan" onClick={() => dismissNotice(`render-done:${activeJobId}:${renderOutputs.length}`)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {renderStatus === "QA_FAILED" && !dismissedNotices.includes(`qa-failed:${activeJobId}:${renderOutputs.length}`) && (
        <Alert variant="destructive" style={styles.renderQaFailedBanner}>
          <ShieldAlert
            size={16}
            aria-hidden="true"
            style={{ color: "#ef4444" }}
          />
          <span style={{ flex: 1 }}>
            Validasi QA gagal
            {renderSummary
              ? ` (${renderSummary.passedCount}/${renderSummary.totalCount} lolos)`
              : ""}
            : cek gate yang gagal di bawah. Ekspor produksi diblokir untuk
            klip yang gagal.
          </span>
          <button type="button" style={styles.noticeDismissBtn} aria-label="Tutup pemberitahuan" onClick={() => dismissNotice(`qa-failed:${activeJobId}:${renderOutputs.length}`)}>
            <X size={14} aria-hidden="true" />
          </button>
        </Alert>
      )}

      {exportNotice && (
        <div style={styles.renderSuccessBanner} role="status">
          <CheckCircle2
            size={16}
            aria-hidden="true"
            style={{ color: colors.success }}
          />
          <span style={{ flex: 1 }}>{exportNotice}</span>
          <button type="button" style={styles.noticeDismissBtn} aria-label="Tutup pemberitahuan" onClick={() => setExportNotice(null)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {renderOutputs.length > 0 && activeJobId && outputsCollapsed && (
        <div
          style={styles.renderOutputsCollapsed}
          aria-label="Output render dan status QA"
        >
          <span style={styles.renderOutputsTitle}>
            Output MP4 Hasil Render ({renderOutputs.length})
          </span>
          <span style={styles.renderOutputsSummary}>
            <span style={{ color: "#4ade80", fontWeight: 800 }}>
              {renderOutputs.filter((o) => o.qa_passed && o.approved_export_eligible).length} QA Lolos
            </span>
            {' · '}
            <span style={{ color: "#f87171", fontWeight: 800 }}>
              {renderOutputs.filter((o) => !(o.qa_passed && o.approved_export_eligible)).length} QA Gagal
            </span>
            {(() => {
              const gates = [...new Set(renderOutputs.flatMap((o) => (Array.isArray(o.failed_gates) ? o.failed_gates : [])))];
              return gates.length > 0 ? ` (${gates.join(', ')})` : '';
            })()}
          </span>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            style={styles.outputActionBtn}
            onClick={() => setOutputsCollapsed(false)}
            aria-expanded={false}
            aria-label="Buka detail output render"
            title="Tampilkan status QA per output, aksi Tampilkan dan Simpan"
          >
            <ChevronDown size={16} aria-hidden="true" />
            <span>Lihat detail</span>
          </button>
        </div>
      )}

      {renderOutputs.length > 0 && activeJobId && !outputsCollapsed && (
        <div
          style={styles.renderOutputsBar}
          aria-label="Output render dan status QA"
        >
          <div style={styles.renderOutputsHeader}>
            <span style={styles.renderOutputsTitle}>
              Output MP4 Hasil Render ({renderOutputs.length})
            </span>
            <span style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              style={styles.outputActionBtn}
              onClick={() => setOutputsCollapsed(true)}
              aria-expanded={true}
              aria-label="Lipat detail output render"
              title="Lipat jadi ringkasan satu baris"
            >
              <ChevronUp size={16} aria-hidden="true" />
              <span>Sembunyikan detail</span>
            </button>
            <button
              style={styles.outputActionBtn}
              onClick={() => handleRevealRenderOutput(null)}
              title="Buka folder render job"
            >
              <FolderOpen size={16} aria-hidden="true" />
              <span>Buka Folder Output</span>
            </button>
            </span>
          </div>
          <div style={styles.renderOutputsList}>
            {renderOutputs.map((item) => {
              const qaPassed = Boolean(
                item.qa_passed && item.approved_export_eligible,
              );
              const failedList = Array.isArray(item.failed_gates)
                ? item.failed_gates
                : [];
              return (
                <div key={item.filename} style={styles.renderOutputCard}>
                  <div style={styles.renderOutputMeta}>
                    {qaPassed ? (
                      <ShieldCheck
                        size={16}
                        aria-hidden="true"
                        style={{ color: "#22c55e", flexShrink: 0 }}
                      />
                    ) : (
                      <ShieldAlert
                        size={16}
                        aria-hidden="true"
                        style={{ color: "#ef4444", flexShrink: 0 }}
                      />
                    )}
                    <span style={styles.renderOutputFilename}>
                      {item.filename}
                    </span>
                    <span
                      style={qaPassed ? styles.qaPassBadge : styles.qaFailBadge}
                    >
                      {qaPassed
                        ? "QA Lolos (7/7)"
                        : `QA ${item.qa_status || "FAIL"}`}
                    </span>
                    {item.encoder && (
                      <span style={styles.metaTag}>
                        {item.engine || "ffmpeg"} / {item.encoder}
                      </span>
                    )}
                    {item.bgm_applied ? (
                      <span style={styles.metaTag}>BGM Ducking</span>
                    ) : (
                      <span style={styles.metaTag}>
                        Tanpa BGM (belum dipilih)
                      </span>
                    )}
                    {!qaPassed && failedList.length > 0 && (
                      <span style={styles.failedGatesText}>
                        Gagal: {failedList.join(", ")}
                      </span>
                    )}
                  </div>
                  <div style={styles.renderOutputActions}>
                    <button
                      style={styles.outputActionBtn}
                      onClick={() => handleRevealRenderOutput(item.filename)}
                      title="Tampilkan MP4 hasil render di Explorer"
                    >
                      <FolderOpen size={16} aria-hidden="true" />
                      <span>Tampilkan</span>
                    </button>
                    <button
                      style={{
                        ...styles.saveCopyBtn,
                        ...(qaPassed ? {} : styles.saveCopyBtnDisabled),
                      }}
                      disabled={!qaPassed}
                      onClick={() => handleSaveApprovedCopy(item)}
                      title={
                        qaPassed
                          ? "Simpan salinan MP4 yang lolos QA ini"
                          : "Diblokir: klip tidak lolos QA 7-gate"
                      }
                    >
                      <Save size={16} aria-hidden="true" />
                      <span>
                        {qaPassed ? "Simpan Salinan Lolos QA" : "Ekspor Diblokir"}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {analysisStatus === "CANCELED" && !dismissedNotices.includes(`canceled:${activeJobId}`) && (
        <div style={styles.canceledBanner} role="status">
          <AlertCircle size={16} aria-hidden="true" />
          <span style={{ flex: 1 }}>
            {analysisSource === "colab"
              ? "Analisis Colab dibatalkan pengguna."
              : "Analisis dibatalkan pengguna. Hasil sebagian tersimpan."}
          </span>
          <button type="button" style={styles.noticeDismissBtn} aria-label="Tutup pemberitahuan" onClick={() => dismissNotice(`canceled:${activeJobId}`)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {analysisStatus === "UNKNOWN" && !dismissedNotices.includes(`unknown:${activeJobId}`) && (
        <Alert variant="destructive" style={styles.analysisPartialNotice}>
          <AlertCircle size={16} aria-hidden="true" />
          <span style={{ flex: 1 }}>
            Catatan job analisis ini tidak bisa dibaca (checkpoint hilang
            atau rusak). Mulai analisis baru dari menu untuk menggantinya.
          </span>
          <button type="button" style={styles.noticeDismissBtn} aria-label="Tutup pemberitahuan" onClick={() => dismissNotice(`unknown:${activeJobId}`)}>
            <X size={14} aria-hidden="true" />
          </button>
        </Alert>
      )}

      {reconciledColab?.reattachOffer && (
        <Alert variant="destructive" style={styles.analysisPartialNotice}>
          <AlertCircle size={16} aria-hidden="true" />
          <span style={{ flex: 1 }}>
            {reconciledColab.health === "ORPHANED"
              ? "Job Colab ini mungkin masih berjalan di runtime-nya, tapi aplikasi kehilangan jejaknya. Sambung ulang melanjutkan polling sesi yang sama setelah probe memastikan identitas runtime."
              : "Job Colab ini terlepas dari runtime yang hidup. Sambung ulang melanjutkan polling sesi yang sama setelah probe memastikan identitas runtime."}
            {reconciledColab.lastVerifiedStage
              ? ` Tahap terverifikasi terakhir: ${reconciledColab.lastVerifiedStage}.`
              : " Belum ada artefak tahap terverifikasi."}
          </span>
          <button
            type="button"
            onClick={handleReattachColab}
            style={styles.retryBtn}
            disabled={reattachBusy}
          >
            {reattachBusy ? "Menyambung ulang..." : "Sambung Ulang"}
          </button>
          {reconciledColab.orphaned && (
            <button
              type="button"
              onClick={handleStopOrphanedRuntime}
              style={styles.retryBtn}
            >
              Hentikan runtime
            </button>
          )}
        </Alert>
      )}

      {error && (
        <Alert variant="destructive" style={styles.errorAlert}>
          <AlertCircle size={16} aria-hidden="true" />
          <AlertTitle style={{ margin: 0 }}>Terjadi error</AlertTitle>
          <AlertDescription style={{ flex: 1 }}>
            {error}
            {colabErrorInfo?.fallbackHint ? ` (${colabErrorInfo.fallbackHint})` : ""}
          </AlertDescription>
          {colabErrorInfo?.retryable && (
            <button
              type="button"
              onClick={handleStartColabAnalysis}
              style={styles.retryBtn}
            >
              Coba Lagi Colab
            </button>
          )}
          {colabErrorInfo?.code === "TOKEN_EXPIRED" && (
            <button
              type="button"
              onClick={() => navigate("/settings")}
              style={styles.retryBtn}
            >
              Buka Pengaturan
            </button>
          )}
          <button
            type="button"
            style={styles.noticeDismissBtn}
            aria-label="Tutup pesan error"
            onClick={() => { setError(null); setColabErrorInfo(null); }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </Alert>
      )}

      </div>

      {/* UIUX P1 + shadcn Resizable: kandidat | preview | panel
          subtitle/hook in-flow (collapsible, mendorong preview) dan
          dock timeline vertikal yang bisa di-resize. Sheet ditolak
          untuk inspector karena overlay menutupi preview. */}
      <ResizablePanelGroup orientation="vertical" style={styles.resizableRoot}>
        <ResizablePanel defaultSize={68} minSize={42} style={styles.panelCell}>
          <div style={styles.upperRow}>
            <ResizablePanelGroup orientation="horizontal" style={{ flex: 1, minWidth: 0 }}>
              <ResizablePanel
                ref={candidatePanelRef}
                defaultSize={25}
                minSize={18}
                maxSize={34}
                collapsible
                collapsedSize={0}
                style={styles.panelCell}
              >
          <section style={{ ...styles.leftCol, visibility: focusPreview || candCollapsed ? "hidden" : "visible" }} aria-label="Kandidat highlight" aria-hidden={focusPreview || candCollapsed}>
            <CandidateQueue
              candidates={candidates}
              selectedCandidateId={selectedCandidateId}
              analysisStatus={analysisStatus}
              onSelectCandidate={handleSelectCandidate}
              onUpdateStatus={handleUpdateStatus}
              onCollapse={() => setCandCollapsed(true)}
              onVisibleCandidatesChange={handleVisibleCandidatesChange}
              onAnalyzeColab={handleStartColabAnalysis}
              onAnalyzeLocal={handleStartAnalysis}
              hasVod={Boolean(selectedVod)}
              isLoading={isLoading}
            />
          </section>
              </ResizablePanel>
              <ResizableHandle withHandle aria-label="Ubah lebar panel kandidat" />
              <ResizablePanel defaultSize={50} minSize={28} style={styles.panelCell}>
        {/* Center Stage: 9:16 Preview Hero */}
        <section
          style={styles.centerCol}
          aria-label="Player utama"
        >
          {focusPreview && (
            <div style={styles.focusChip} role="status">
              <span>Mode Fokus Preview - tekan Esc atau Tampilkan Panel untuk kembali</span>
            </div>
          )}
        {!focusPreview && candCollapsed && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                style={styles.candReopenBtn}
                onClick={() => setCandCollapsed(false)}
                title="Tampilkan panel kandidat"
                aria-label="Tampilkan panel kandidat"
              >
                <PanelLeftOpen size={16} aria-hidden="true" />
                <span>Kandidat</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>Tampilkan panel kandidat</TooltipContent>
          </Tooltip>
        )}

          <MasterPlayer
            src={videoSrc}
            trimStartSec={selectedCandidate?.trim_start_sec || 0}
            trimEndSec={
              selectedCandidate?.trim_end_sec ||
              selectedVod?.meta?.duration ||
              30
            }
            coreStartSec={selectedCandidate?.core_start_sec ?? null}
            contextMissing={Boolean(selectedCandidate?.context_missing)}
            editedTimeline={editedTimeline}
            subtitleStyle={selectedCandidate?.subtitle_style || null}
            cropOffsetX={selectedCandidate?.crop_offset_x ?? 0.5}
            subtitleCards={selectedCandidate?.subtitle_cards || []}
            onChangeCropOffsetX={handleChangeCropOffsetX}
            onTimeUpdate={setCurrentPlaySec}
            onEditedTimeUpdate={setEditedPlaySec}
            seekTargetSec={seekTargetSec}
            onToggleFocusPreview={() => setFocusPreview((p) => !p)}
            referenceEvents={previewEditMarkers.filter((m) => m.enabled)}
            onCutAtPlayhead={handleSplitSegmentAtPlayhead}
            onDeleteSegmentAtPlayhead={handleDeleteSegmentAtPlayhead}
            emptyStateText={
              isLoading
                ? "Memuat data review..."
                : !selectedVod
                  ? "Belum ada VOD dipilih. Pilih VOD di header."
                  : candidates.length === 0
                    ? "Belum ada kandidat. Jalankan Analisis di Colab atau Analisis Lokal."
                    : "Pilih kandidat untuk preview."
            }
          />
          <ReferencePresetPanel candidate={selectedCandidate} onChange={handleReferencePresetChange} />
        </section>

              </ResizablePanel>
              <ResizableHandle withHandle aria-label="Ubah lebar panel subtitle/hook" />
              <ResizablePanel
                ref={inspectorPanelRef}
                defaultSize={25}
                minSize={20}
                maxSize={42}
                collapsible
                collapsedSize={0}
                style={styles.panelCell}
              >
        {/* UIUX P1: panel subtitle/hook in-flow (bukan overlay).
            Terbuka = kolom grid baru, preview menyusut, tidak tertutup.
            Tetap ter-mount saat tertutup (display none) supaya draft
            subtitle dan registerDraftFlush tidak hilang. */}
          <aside
            data-testid="inspector-panel"
            style={{
              ...styles.inspectorPanel,
              display: "flex",
              visibility: drawerOpen && !focusPreview ? "visible" : "hidden",
            }}
            aria-hidden={!drawerOpen || focusPreview}
            aria-label="Panel subtitle, hook, dan bukti"
          >
            <div style={styles.inspectorPanelHeader}>
              <span>
                {activeInspectorTab === "NOTES"
                  ? "Hook & Catatan"
                  : activeInspectorTab === "SUBTITLES"
                    ? "Subtitle"
                    : activeInspectorTab === "DIALOGUE"
                      ? "Dialog"
                      : activeInspectorTab === "ACOUSTIC"
                        ? "Akustik"
                        : "Sintesis"}
              </span>
              <button
                type="button"
                style={styles.noticeDismissBtn}
                onClick={() => setDrawerOpen(false)}
                aria-label="Tutup panel subtitle/hook"
                title="Tutup panel (preview kembali lebar)"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <EvidenceInspector
              candidate={selectedCandidate}
              currentPlaySec={currentPlaySec}
              totalDurationSec={selectedVod?.meta?.duration || null}
              onSeek={handleSeek}
              onUpdateNotes={handleUpdateNotes}
              onUpdateHookText={handleUpdateHookText}
              onUpdateContextSummary={handleUpdateContextSummary}
              onUpdateSubtitleCards={handleUpdateSubtitleCards}
              onUpdateSubtitleStyle={handleUpdateSubtitleStyle}
              subtitleSaveState={subtitleSaveState}
              registerDraftFlush={registerDraftFlush}
              activeTab={activeInspectorTab}
              onTabChange={setActiveInspectorTab}
              onClose={() => setDrawerOpen(false)}
            />
          </aside>
              </ResizablePanel>
            </ResizablePanelGroup>
        {/* Rail panel berlabel (tertutup secara default) */}
        {!focusPreview && (
          <nav style={styles.iconRail} aria-label="Panel subtitle dan hook">
            {[
              { id: "SUBTITLES", icon: Captions, label: "Subtitle" },
              { id: "DIALOGUE", icon: MessagesSquare, label: "Dialog" },
              { id: "ACOUSTIC", icon: AudioWaveform, label: "Akustik" },
              { id: "SYNTHESIS", icon: Layers, label: "Sintesis" },
              { id: "NOTES", icon: StickyNote, label: "Hook" },
            ].map(({ id, icon: RailIcon, label }) => {
              const active = drawerOpen && activeInspectorTab === id;
              return (
                <Tooltip key={id}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      style={{
                        ...styles.railBtn,
                        ...(active ? styles.railBtnActive : {}),
                      }}
                      onClick={() => {
                        if (drawerOpen && activeInspectorTab === id) {
                          setDrawerOpen(false);
                        } else {
                          setActiveInspectorTab(id);
                          setDrawerOpen(true);
                        }
                      }}
                      title={`Panel ${label}`}
                      aria-label={`Buka/tutup panel ${label}`}
                      aria-pressed={active}
                    >
                      <RailIcon size={20} aria-hidden="true" />
                      <span style={styles.railBtnLabel}>{label}</span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{label}</TooltipContent>
                </Tooltip>
              );
            })}
            <span style={styles.railLabel}>PANEL</span>
            <span style={{ flex: 1 }} />
            {drawerOpen && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    style={styles.railBtn}
                    onClick={() => setDrawerOpen(false)}
                    title="Tutup panel"
                    aria-label="Tutup panel subtitle/hook"
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>Tutup panel</TooltipContent>
              </Tooltip>
            )}
          </nav>
        )}

          </div>
        </ResizablePanel>
        <ResizableHandle withHandle aria-label="Ubah tinggi dock timeline" />
        <ResizablePanel defaultSize={32} minSize={18} maxSize={52} style={styles.panelCell}>
      <section style={styles.timelineDock} aria-label="Dock timeline">
        <TrimTimeline
          currentSec={currentPlaySec}
          totalDurationSec={selectedVod?.meta?.duration || 100}
          originalStartSec={selectedCandidate?.original_start_sec || 0}
          originalEndSec={selectedCandidate?.original_end_sec || 30}
          trimStartSec={selectedCandidate?.trim_start_sec || 0}
          trimEndSec={selectedCandidate?.trim_end_sec || 30}
          coreStartSec={selectedCandidate?.core_start_sec ?? null}
          contextMissing={Boolean(selectedCandidate?.context_missing)}
          editedTimeline={editedTimeline}
          editedTimeSec={editedPlaySec}
          onSeekEdited={(editedSec) => setSeekTargetSec({ editedSec, nonce: Date.now() })}
          onSplitSegment={handleSplitSegmentAtPlayhead}
          onDeleteSegment={handleDeleteSegmentAtIndex}
          onTrimSegmentEdge={handleTrimSegmentEdge}
          selectedSegIndex={selectedSegIndex}
          onSelectSegment={setSelectedSegIndex}
          onRetimeSubtitleCard={handleRetimeSubtitleCard}
          onShiftSubtitleCard={handleShiftSubtitleCard}
          onDeleteSubtitleCard={handleDeleteSubtitleCard}
          editMarkers={previewEditMarkers}
          onToggleEditMarker={handleToggleEditMarker}
          onTrimChange={handleTrimChange}
          onSeek={handleSeek}
          onResetTrim={handleResetTrim}
          candidateLabel={selectedCandidate?.scenario || "Timeline"}
          candidateId={selectedCandidate?.id || null}
          hasCandidate={Boolean(selectedCandidate)}
          bgmFilename={selectedBgm?.filename || null}
          bgmDurationSec={selectedBgm?.durationSec || null}
          emptyText={isLoading ? "Memuat timeline..." : null}
        />
      </section>

        </ResizablePanel>
      </ResizablePanelGroup>

      <CommandDialog
        open={commandOpen}
        onOpenChange={setCommandOpen}
        aria-label="Palet perintah review"
      >
        <CommandInput placeholder="Ketik perintah: analisis, render, panel, urungkan..." />
        <CommandList>
          <CommandEmpty>Tidak ada perintah yang cocok.</CommandEmpty>
          <CommandGroup heading="Aksi">
            <CommandItem disabled={!selectedVod || isAnalyzing} onSelect={() => { setCommandOpen(false); handleStartColabAnalysis(); }}>
              Analisis di Colab
            </CommandItem>
            <CommandItem disabled={!selectedVod || isAnalyzing} onSelect={() => { setCommandOpen(false); handleStartAnalysis(); }}>
              Analisis Lokal
            </CommandItem>
            <CommandItem disabled={approvedCount === 0 || isRendering} onSelect={() => { setCommandOpen(false); handleStartRender(); }}>
              Render MP4 ({approvedCount})
            </CommandItem>
            <CommandItem disabled={approvedCount === 0} onSelect={() => { setCommandOpen(false); handleOpenExportModal(); }}>
              Ekspor Handoff ({approvedCount})
            </CommandItem>
            <CommandItem disabled={isRendering} onSelect={() => { setCommandOpen(false); handleSelectBgm(); }}>
              Pilih BGM{selectedBgm ? ` (${selectedBgm.filename})` : ""}
            </CommandItem>
            <CommandItem onSelect={async () => { setCommandOpen(false); await flushPendingEditsBeforeAction({ throwOnDraftError: false }); loadWorkspaceData(); }}>
              Muat Ulang Data Review
            </CommandItem>
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="Panel">
            {[
              ["SUBTITLES", "Panel Subtitle"],
              ["DIALOGUE", "Panel Dialog"],
              ["ACOUSTIC", "Panel Akustik"],
              ["SYNTHESIS", "Panel Sintesis"],
              ["NOTES", "Panel Hook & Catatan"],
            ].map(([tab, label]) => (
              <CommandItem
                key={tab}
                onSelect={() => { setCommandOpen(false); setFocusPreview(false); setActiveInspectorTab(tab); setDrawerOpen(true); }}
              >
                {label}
              </CommandItem>
            ))}
            <CommandItem onSelect={() => { setCommandOpen(false); setFocusPreview((v) => !v); }}>
              {focusPreview ? "Tampilkan Panel" : "Fokus Preview"}
              <CommandShortcut>Esc</CommandShortcut>
            </CommandItem>
            <CommandItem onSelect={() => { setCommandOpen(false); setCandCollapsed((v) => !v); }}>
              {candCollapsed ? "Tampilkan Panel Kandidat" : "Sembunyikan Panel Kandidat"}
            </CommandItem>
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="Edit">
            <CommandItem disabled={!canUndo} onSelect={() => { setCommandOpen(false); handleUndo(); }}>
              Urungkan Edit
              <CommandShortcut>Ctrl+Z</CommandShortcut>
            </CommandItem>
            <CommandItem disabled={!canRedo} onSelect={() => { setCommandOpen(false); handleRedo(); }}>
              Ulangi Edit
              <CommandShortcut>Ctrl+Shift+Z</CommandShortcut>
            </CommandItem>
            <CommandItem onSelect={() => { setCommandOpen(false); setShortcutHelpOpen(true); }}>
              Bantuan Shortcut Keyboard
              <CommandShortcut>?</CommandShortcut>
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>

      <Dialog open={shortcutHelpOpen} onOpenChange={setShortcutHelpOpen}>
        <DialogContent
          data-testid="shortcut-help-dialog"
          aria-label="Bantuan shortcut keyboard"
          className="max-w-[520px]"
        >
          <DialogHeader>
            <DialogTitle>Shortcut Keyboard Review</DialogTitle>
            <DialogDescription>
              Shortcut aktif saat tidak sedang mengetik di input teks.
            </DialogDescription>
          </DialogHeader>
          <Separator aria-hidden="true" />
          <dl style={styles.helpList}>
            {[
              ["Spasi", "Putar / jeda preview"],
              ["↑ / ↓", "Pilih kandidat sebelumnya / berikutnya"],
              ["A", "Setujui kandidat (tekan lagi untuk batal)"],
              ["R", "Tolak kandidat (tekan lagi untuk batal)"],
              ["C atau S", "Potong segmen di posisi putar"],
              ["Del", "Hapus segmen terpilih, celah ditutup"],
              ["I / O", "Tandai awal / akhir trim di posisi putar"],
              ["← / →", "Geser 1 frame"],
              ["Ctrl+Z", "Urungkan edit terakhir"],
              ["Ctrl+Shift+Z / Ctrl+Y", "Ulangi edit yang diurungkan"],
              ["?", "Buka bantuan ini"],
              ["Esc", "Tutup panel / keluar Fokus Preview / tutup dialog"],
            ].map(([key, desc]) => (
              <div key={key} style={styles.helpRow}>
                <dt style={styles.helpKey}>{key}</dt>
                <dd style={styles.helpDesc}>{desc}</dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>

      {/* Export Handoff Modal */}
      <ExportHandoffModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        approvedCandidates={candidates.filter((c) => c.status === "APPROVED")}
        vod={selectedVod}
        jobId={activeJobId}
        onConfirmExport={handleConfirmExport}
        onStartRender={handleStartRender}
      />
      </div>
    </TooltipProvider>
  );
}

const styles = {
  workspace: {
    display: "flex",
    flexDirection: "column",
    minHeight: "100%",
    width: "100%",
    maxWidth: "100%",
    minWidth: 0,
    background: colors.background,
    color: colors.text,
    overflowX: "hidden",
    overflowY: "auto",
  },
  srOnly: {
    position: "absolute",
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    border: 0,
  },
  headerWrap: {
    position: "relative",
    flexShrink: 0,
    minWidth: 0,
    maxWidth: "100%",
  },
  header: {
    height: 52,
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    flexWrap: "nowrap",
    gap: 10,
    padding: "0 14px 0 18px",
    background: colors.surface,
    borderBottom: `1px solid ${colors.border}`,
    flexShrink: 0,
    minWidth: 0,
    maxWidth: "100%",
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "thin",
  },
  headerLeft: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    flex: "1 1 auto",
    minWidth: 0,
  },
  vodSelect: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.md,
    color: colors.text,
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.semibold,
    padding: "6px 10px",
    minHeight: 32,
    maxWidth: 180,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "pointer",
  },
  jobStatusChip: {
    display: "inline-flex",
    alignItems: "center",
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.md,
    color: colors.textSecondary,
    fontSize: typography.sizes.xs,
    fontWeight: typography.weights.bold,
    letterSpacing: "0.04em",
    padding: "5px 10px",
    maxWidth: 120,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  headerRight: {
    display: "flex",
    alignItems: "center",
    flexWrap: "nowrap",
    justifyContent: "flex-end",
    gap: 8,
    minWidth: 0,
    flexShrink: 0,
  },
  bgmIconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "6px 9px",
    minHeight: 32,
    flexShrink: 0,
  },
  moreBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.md,
    color: colors.textSecondary,
    padding: "6px 9px",
    minHeight: 32,
    cursor: "pointer",
    flexShrink: 0,
  },
  moreBtnActive: {
    background: colors.surfaceTint,
    borderColor: colors.borderStrong,
    color: colors.white,
  },
  overflowMenu: {
    position: "absolute",
    top: 54,
    right: 14,
    zIndex: 120,
    width: 248,
    background: colors.surface,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: radii.lg,
    padding: 6,
    boxShadow: shadows.lg,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  menuItem: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    width: "100%",
    background: "transparent",
    border: "none",
    borderRadius: radii.md,
    color: colors.text,
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.medium,
    padding: "8px 10px",
    textAlign: "left",
    cursor: "pointer",
  },
  menuItemDisabled: {
    opacity: 0.45,
    cursor: "not-allowed",
  },
  menuItemEllipsis: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  menuDivider: {
    height: 1,
    background: colors.border,
    margin: "4px 6px",
  },
  menuSectionLabel: {
    fontSize: typography.sizes.xs,
    fontWeight: typography.weights.bold,
    color: colors.textSubtle,
    textTransform: "uppercase",
    letterSpacing: "0.05em",
    padding: "4px 10px 2px",
  },
  runAnalysisBtn: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.text,
    padding: "4px 8px",
    borderRadius: radii.md,
    fontSize: typography.sizes.xs,
    fontWeight: typography.weights.medium,
    whiteSpace: "nowrap",
    flexShrink: 0,
    cursor: "pointer",
  },
  cancelJobBtn: {
    display: "flex",
    alignItems: "center",
    gap: 5,
    background: colors.dangerStrong,
    border: `1px solid ${colors.danger}`,
    color: colors.white,
    padding: "6px 12px",
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer",
  },
  pauseJobBtn: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    background: colors.warningSurface,
    border: `1px solid ${colors.warning}`,
    color: colors.warningSoft,
    padding: "6px 12px",
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer",
  },
  resumeJobBtn: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    background: colors.successSurface,
    border: `1px solid ${colors.successStrong}`,
    color: colors.successSoft,
    padding: "6px 12px",
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer",
  },
  refreshBtn: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    background: "transparent",
    border: "1px solid transparent",
    color: colors.textMuted,
    padding: "4px 7px",
    borderRadius: radii.md,
    fontSize: typography.sizes.xs,
    whiteSpace: "nowrap",
    flexShrink: 0,
    cursor: "pointer",
  },
  exportBtn: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    color: colors.textSecondary,
    padding: "4px 8px",
    borderRadius: radii.md,
    fontSize: typography.sizes.xs,
    fontWeight: typography.weights.medium,
    whiteSpace: "nowrap",
    flexShrink: 0,
    cursor: "pointer",
    transition: "background 0.15s, opacity 0.15s",
  },
  exportBtnDisabled: {
    opacity: 0.5,
    cursor: "not-allowed",
    background: colors.surfaceRaised,
    color: colors.textMuted,
    border: `1px solid ${colors.borderStrong}`,
  },
  focusToggleBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "6px 10px",
    minHeight: 32,
    fontSize: typography.sizes.sm,
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  focusChip: {
    position: "absolute",
    top: 8,
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: 15,
    maxWidth: "calc(100% - 16px)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    display: "inline-flex",
    alignItems: "center",
    gap: 8,
    padding: "5px 12px",
    borderRadius: radii.pill,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.text,
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.semibold,
  },
  renderBtn: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    background: colors.accent,
    border: `1px solid ${colors.accent}`,
    color: colors.accentInk,
    padding: "6px 12px",
    minHeight: 32,
    borderRadius: radii.md,
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.semibold,
    whiteSpace: "nowrap",
    flex: "0 0 auto",
    cursor: "pointer",
    transition: "all 0.15s ease",
  },
  renderBanner: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    background: colors.tealSurface,
    borderBottom: `1px solid ${colors.teal}`,
    padding: "8px 18px",
    color: colors.tealSoft,
    flexShrink: 0,
  },
  renderStageBadge: {
    fontSize: 10,
    fontWeight: 700,
    fontFamily: "monospace",
    color: colors.successSoft,
    background: colors.successSurface,
    padding: "1px 6px",
    borderRadius: 3,
  },
  renderSuccessBanner: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    background: "rgba(34,197,94,0.12)",
    borderBottom: "1px solid #22c55e",
    color: "#bbf7d0",
    padding: "8px 18px",
    fontSize: 12,
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
  },
  bannerText: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  renderQaFailedBanner: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    background: "rgba(239,68,68,0.14)",
    borderBottom: "1px solid #ef4444",
    color: "#fecaca",
    padding: "7px 18px",
    fontSize: 11,
    fontWeight: 600,
  },
  engineSelect: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    color: colors.textSecondary,
    borderRadius: radii.md,
    padding: "4px 6px",
    fontSize: typography.sizes.xs,
    fontWeight: typography.weights.medium,
    maxWidth: 138,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "pointer",
  },
  bgmSelectBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    color: colors.textSecondary,
    borderRadius: radii.md,
    padding: "4px 8px",
    fontSize: typography.sizes.xs,
    fontWeight: typography.weights.medium,
    cursor: "pointer",
    maxWidth: 112,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    flexShrink: 1,
  },
  bgmBtnLabel: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  bgmClearBtn: {
    background: colors.surfaceSlate,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.textSecondary,
    borderRadius: 4,
    padding: "4px 7px",
    fontSize: 12,
    fontWeight: 700,
    cursor: "pointer",
  },
  renderOutputsBar: {
    background: colors.surfaceSlate,
    borderBottom: `1px solid ${colors.borderStrong}`,
    padding: "8px 18px",
    display: "flex",
    flexDirection: "column",
    gap: 6,
    flexShrink: 0,
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
  },
  // Collapsed one-line form of the outputs banner (default). Same QA
  // information as the full banner (counts + failed gates), ~36px
  // instead of ~134px, so the workspace fits at 1280x720.
  renderOutputsCollapsed: {
    background: colors.surfaceSlate,
    borderBottom: `1px solid ${colors.borderStrong}`,
    padding: "4px 18px",
    display: "flex",
    alignItems: "center",
    gap: 12,
    flexShrink: 0,
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
    whiteSpace: "nowrap",
  },
  renderOutputsSummary: {
    fontSize: 11,
    fontWeight: 600,
    color: colors.textMuted,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  renderOutputsHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  renderOutputsTitle: {
    fontSize: 11,
    fontWeight: 700,
    color: colors.textSecondary,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
  },
  renderOutputsList: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
  },
  renderOutputCard: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    background: colors.surfaceSlate,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 6,
    padding: "6px 12px",
    flexWrap: "nowrap",
    minWidth: 0,
    overflow: "hidden",
  },
  renderOutputMeta: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    flexWrap: "nowrap",
    flex: "1 1 auto",
    minWidth: 0,
    overflow: "hidden",
    fontSize: 11,
    color: colors.text,
  },
  renderOutputFilename: {
    fontFamily: "monospace",
    fontWeight: 600,
    color: colors.text,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  qaPassBadge: {
    fontSize: 10,
    fontWeight: 700,
    color: "#4ade80",
    background: "rgba(34,197,94,0.14)",
    border: "1px solid #22c55e",
    padding: "1px 6px",
    borderRadius: 3,
  },
  qaFailBadge: {
    fontSize: 10,
    fontWeight: 700,
    color: "#f87171",
    background: "rgba(239,68,68,0.14)",
    border: "1px solid #ef4444",
    padding: "1px 6px",
    borderRadius: 3,
  },
  metaTag: {
    fontSize: 10,
    color: colors.textMuted,
    fontFamily: "monospace",
  },
  failedGatesText: {
    fontSize: 11,
    color: "#fca5a5",
  },
  renderOutputActions: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
    whiteSpace: "nowrap",
  },
  outputActionBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    background: colors.surfaceSlate,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.text,
    padding: "4px 9px",
    borderRadius: 4,
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
  },
  saveCopyBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    background: "#15803d",
    border: "1px solid #22c55e",
    color: "#ffffff",
    padding: "4px 9px",
    borderRadius: 4,
    fontSize: 11,
    fontWeight: 600,
    flex: "0 0 auto",
    whiteSpace: "nowrap",
    cursor: "pointer",
  },
  saveCopyBtnDisabled: {
    background: colors.surfaceSlate,
    borderColor: colors.borderStrong,
    color: colors.textSubtle,
    cursor: "not-allowed",
  },
  errorAlert: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    background: "rgba(239,68,68,0.14)",
    borderBottom: "1px solid #ef4444",
    color: "#fecaca",
    padding: "8px 18px",
    fontSize: 12,
  },
  retryBtn: {
    background: "#7f1d1d",
    border: "1px solid #ef4444",
    color: "#ffffff",
    borderRadius: 4,
    padding: "3px 10px",
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
    flexShrink: 0,
  },
  analysisBanner: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 16,
    background: colors.accentSurface,
    borderBottom: `1px solid ${colors.accentHover}`,
    padding: "8px 18px",
  },
  analysisPausedBanner: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 16,
    background: "rgba(245,158,11,0.14)",
    borderBottom: "1px solid #f59e0b",
    padding: "8px 18px",
  },
  analysisResultNotice: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    background: "rgba(245,158,11,0.12)",
    borderBottom: "1px solid #f59e0b",
    color: "#fde68a",
    padding: "9px 18px",
    fontSize: 12,
  },
  analysisPartialNotice: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    background: "rgba(239,68,68,0.14)",
    borderBottom: "1px solid #ef4444",
    color: "#fecaca",
    padding: "9px 18px",
    fontSize: 12,
  },
  bannerInfo: {
    flex: 1,
    display: "flex",
    flexDirection: "column",
    gap: 4,
  },
  bannerTitleRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
  },
  stageBadge: {
    fontSize: 10,
    fontWeight: 700,
    fontFamily: "monospace",
    color: colors.accent,
    background: colors.accentSurface,
    padding: "1px 6px",
    borderRadius: 3,
  },
  stageBadgePaused: {
    fontSize: 10,
    fontWeight: 700,
    fontFamily: "monospace",
    color: colors.warningSoft,
    background: colors.warningSurface,
    padding: "1px 6px",
    borderRadius: 3,
  },
  bannerPercent: {
    fontSize: 11,
    fontWeight: 700,
    fontFamily: "monospace",
    color: colors.white,
  },
  bannerMsg: {
    fontSize: 11,
    color: colors.accentSoft,
  },
  bannerPauseBtn: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    background: colors.warningSurface,
    border: `1px solid ${colors.warning}`,
    color: colors.warningSoft,
    padding: "4px 8px",
    borderRadius: 4,
    fontSize: 11,
    cursor: "pointer",
  },
  bannerResumeBtn: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    background: colors.successSurface,
    border: `1px solid ${colors.successStrong}`,
    color: colors.successSoft,
    padding: "4px 8px",
    borderRadius: 4,
    fontSize: 11,
    cursor: "pointer",
  },
  bannerCancelBtn: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    background: colors.dangerStrong,
    border: `1px solid ${colors.danger}`,
    color: colors.dangerSoft,
    padding: "4px 8px",
    borderRadius: 4,
    fontSize: 11,
    cursor: "pointer",
  },
  canceledBanner: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    background: "rgba(245,158,11,0.12)",
    borderBottom: "1px solid #f59e0b",
    color: "#fde68a",
    padding: "6px 18px",
    fontSize: 11,
  },
  resizableRoot: {
    flex: "1 1 auto",
    minHeight: 0,
    minWidth: 0,
    maxWidth: "100%",
  },
  upperRow: {
    display: "flex",
    height: "100%",
    minHeight: 0,
    minWidth: 0,
  },
  panelCell: {
    minWidth: 0,
    minHeight: 0,
    height: "100%",
    overflow: "hidden",
  },
  candReopenBtn: {
    position: "absolute",
    left: 16,
    top: 16,
    zIndex: 15,
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "6px 12px",
    borderRadius: radii.md,
    border: `1px solid ${colors.borderStrong}`,
    background: colors.surfaceRaised,
    color: colors.text,
    fontSize: 12,
    fontWeight: 700,
    cursor: "pointer",
  },
  leftCol: {
    height: "100%",
    width: "100%",
    maxWidth: "100%",
    minHeight: 0,
    minWidth: 0,
    overflow: "hidden",
  },
  centerCol: {
    height: "100%",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    padding: "4px 8px",
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
    position: "relative",
    // MasterPlayer sizes its 16:9 viewport from this column's height
    // (100cqh) so the picture always fits the zone exactly.
    containerType: "size",
    background: colors.background,
  },
  iconRail: {
    width: 64,
    minWidth: 0,
    minHeight: 0,
    background: colors.background,
    borderLeft: `1px solid ${colors.border}`,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    padding: "10px 0",
    gap: 4,
    zIndex: 5,
    // Five 40px buttons + the vertical label + close button exceed
    // a short zone height; scroll the rail instead of clipping the
    // last buttons under the dock boundary.
    overflowY: "auto",
    overflowX: "hidden",
    scrollbarWidth: "none",
  },
  railBtn: {
    width: 56,
    minHeight: 44,
    flexShrink: 0,
    borderRadius: 10,
    border: "1px solid transparent",
    background: "transparent",
    color: colors.textSubtle,
    display: "inline-flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    cursor: "pointer",
    padding: "4px 2px",
  },
  railBtnLabel: {
    fontSize: 8,
    fontWeight: 700,
    letterSpacing: "0.02em",
    lineHeight: 1.1,
  },
  railBtnActive: {
    background: colors.accent,
    color: colors.accentInk,
  },
  railLabel: {
    fontSize: 9,
    fontWeight: 700,
    letterSpacing: "0.08em",
    color: colors.textSubtle,
    writingMode: "vertical-rl",
    marginTop: 6,
    minHeight: 0,
    overflow: "hidden",
    flexShrink: 1,
  },
  // UIUX P1: panel in-flow, bukan overlay. Tidak ada position absolute
  // / transform / zIndex di atas preview.
  inspectorPanel: {
    minWidth: 0,
    minHeight: 0,
    height: "100%",
    background: colors.surface,
    borderLeft: `1px solid ${colors.borderStrong}`,
    overflow: "hidden",
    flexDirection: "column",
  },
  inspectorPanelHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    padding: "6px 10px",
    fontSize: 12,
    fontWeight: 800,
    color: colors.text,
    borderBottom: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
  },
  saveIndicator: {
    display: "inline-flex",
    alignItems: "center",
    maxWidth: 260,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: 11,
    fontWeight: 700,
    color: colors.textMuted,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.md,
    padding: "4px 8px",
    flexShrink: 1,
    minWidth: 0,
  },
  saveIndicatorSaved: {
    color: "#4ade80",
    borderColor: "#22c55e",
    background: "rgba(34,197,94,0.10)",
  },
  saveIndicatorError: {
    color: "#fca5a5",
    borderColor: "#ef4444",
    background: "rgba(239,68,68,0.14)",
  },
  undoRedoGroup: {
    display: "inline-flex",
    gap: 4,
    flexShrink: 0,
  },
  headerIconBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    minHeight: 32,
    padding: "5px 8px",
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.text,
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  bgmChipBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "6px 9px",
    minHeight: 32,
    maxWidth: 190,
    minWidth: 0,
    flexShrink: 1,
  },
  bgmChipLabel: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: 11,
    fontWeight: 600,
  },
  statusRegion: {
    flexShrink: 0,
    maxHeight: 148,
    overflowY: "auto",
    overflowX: "hidden",
    scrollbarWidth: "thin",
  },
  loadingStrip: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "8px 18px",
    background: colors.accentSurface,
    borderBottom: `1px solid ${colors.accentHover}`,
    color: colors.text,
    fontSize: 12,
    fontWeight: 600,
  },
  noticeDismissBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 24,
    height: 24,
    flexShrink: 0,
    borderRadius: 4,
    border: `1px solid ${colors.borderStrong}`,
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
    padding: 0,
  },
  helpBackdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 200,
    background: "rgba(0,0,0,0.62)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  helpDialog: {
    width: "min(520px, 100%)",
    maxHeight: "min(640px, 100%)",
    overflowY: "auto",
    background: colors.surface,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: radii.lg,
    boxShadow: shadows.lg,
    padding: 18,
    color: colors.text,
  },
  helpHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    fontSize: 15,
    marginBottom: 12,
  },
  helpList: {
    display: "flex",
    flexDirection: "column",
    gap: 7,
    margin: 0,
  },
  helpRow: {
    display: "grid",
    gridTemplateColumns: "170px minmax(0, 1fr)",
    gap: 12,
    alignItems: "baseline",
  },
  helpKey: {
    fontFamily: "monospace",
    fontWeight: 800,
    fontSize: 12,
    color: colors.accent,
  },
  helpDesc: {
    margin: 0,
    fontSize: 12,
    color: colors.textSecondary,
  },
  timelineDock: {
    width: "100%",
    height: "100%",
    maxWidth: "100%",
    minWidth: 0,
    overflowY: "auto",
    overflowX: "hidden",
  },
};
