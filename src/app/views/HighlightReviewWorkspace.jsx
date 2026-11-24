import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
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
} from 'lucide-react';
import MasterPlayer from '../components/review/MasterPlayer';
import TrimTimeline from '../components/review/TrimTimeline';
import CandidateQueue from '../components/review/CandidateQueue';
import EvidenceInspector from '../components/review/EvidenceInspector';
import ExportHandoffModal from '../components/review/ExportHandoffModal';
import { synthesizeCandidates } from '../utils/candidateSynthesizer';

export default function HighlightReviewWorkspace() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const [vods, setVods] = useState([]);
  const [selectedVodId, setSelectedVodId] = useState(searchParams.get('vodId') || null);
  const [activeJobId, setActiveJobId] = useState(searchParams.get('jobId') || null);

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);

  // Evidence and Review State
  const [triageLedger, setTriageLedger] = useState(null);
  const [detailedEvidence, setDetailedEvidence] = useState(null);
  const [visualEvidence, setVisualEvidence] = useState(null);
  const [reviewState, setReviewState] = useState(null);

  // Synthesized Candidates
  const [candidates, setCandidates] = useState([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState(null);

  // Playhead and Seeking
  const [currentPlaySec, setCurrentPlaySec] = useState(0);
  const [seekTargetSec, setSeekTargetSec] = useState(null);

  // Export Modal
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);

  // Load VOD library on mount
  useEffect(() => {
    if (!window.electronAPI) return;
    window.electronAPI.listVods().then((list) => {
      setVods(list);
      if (!selectedVodId && list.length > 0) {
        setSelectedVodId(list[0].id);
      }
    }).catch((err) => setError(err.message));
  }, [selectedVodId]);

  // Find currently selected VOD record
  const selectedVod = useMemo(() => {
    return vods.find((v) => v.id === selectedVodId) || null;
  }, [vods, selectedVodId]);

  // Load intelligence evidence and review state for the selected VOD
  const loadWorkspaceData = useCallback(async () => {
    if (!selectedVod || !window.electronAPI) return;
    setIsLoading(true);
    setError(null);

    try {
      // Determine active jobId: either query param or fallback derived from vodId
      const targetJobId = activeJobId || `job_${selectedVod.id}_acceptance`;

      const [ledger, detailed, visual, revState, highlights] = await Promise.all([
        window.electronAPI.getTriageLedger(targetJobId).catch(() => null),
        window.electronAPI.getDetailedEvidence(targetJobId).catch(() => null),
        window.electronAPI.getVisualEvidence(targetJobId).catch(() => null),
        window.electronAPI.getReviewState(targetJobId).catch(() => null),
        (window.electronAPI.getCandidateHighlights ? window.electronAPI.getCandidateHighlights(targetJobId) : Promise.resolve(null)).catch(() => null),
      ]);

      setTriageLedger(ledger);
      setDetailedEvidence(detailed);
      setVisualEvidence(visual);
      setReviewState(revState || { version: 1, job_id: targetJobId, candidates: {} });
      setActiveJobId(targetJobId);

      // Synthesize candidate moments
      const synth = synthesizeCandidates(ledger, detailed, visual, revState, highlights);
      setCandidates(synth);

      if (synth.length > 0) {
        setSelectedCandidateId(synth[0].id);
      }
    } catch (err) {
      setError(`Failed to load review data: ${err.message}`);
    } finally {
      setIsLoading(false);
    }
  }, [selectedVod, activeJobId]);

  useEffect(() => {
    loadWorkspaceData();
  }, [loadWorkspaceData]);

  // Analysis Worker Controls (Slice 3B.4)
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisPercent, setAnalysisPercent] = useState(0);
  const [analysisStage, setAnalysisStage] = useState('');
  const [analysisMessage, setAnalysisMessage] = useState('');
  const [analysisStatus, setAnalysisStatus] = useState('IDLE');

  // Render Execution Controls
  const [isRendering, setIsRendering] = useState(false);
  const [renderPercent, setRenderPercent] = useState(0);
  const [renderStage, setRenderStage] = useState('');
  const [renderMessage, setRenderMessage] = useState('');
  const [renderStatus, setRenderStatus] = useState('IDLE');
  const [renderOutputs, setRenderOutputs] = useState([]);

  // Subscribe to analysis progress and lifecycle events from main process
  useEffect(() => {
    if (!window.electronAPI) return;
    const cleanup = window.electronAPI.onAnalysisEvent((msg) => {
      if (!msg) return;
      if (msg.event === 'progress') {
        setIsAnalyzing(true);
        setAnalysisStatus('RUNNING');
        const data = msg.data || {};
        if (data.percent != null) setAnalysisPercent(Math.round(data.percent));
        if (data.stage) setAnalysisStage(data.stage);
        if (data.message) setAnalysisMessage(data.message);
      } else if (msg.event === 'complete') {
        setIsAnalyzing(false);
        setAnalysisStatus('COMPLETED');
        setAnalysisPercent(100);
        setAnalysisMessage('Analysis complete');
        loadWorkspaceData();
      } else if (msg.event === 'error') {
        setIsAnalyzing(false);
        setAnalysisStatus('FAILED');
        setError(msg.data?.message || 'Worker error');
      } else if (msg.event === 'canceled') {
        setIsAnalyzing(false);
        setAnalysisStatus('CANCELED');
        setAnalysisMessage('Worker execution canceled');
      }
    });
    return cleanup;
  }, [loadWorkspaceData]);

  // Subscribe to render progress events from main process
  useEffect(() => {
    if (!window.electronAPI || !window.electronAPI.onRenderEvent) return;
    const cleanup = window.electronAPI.onRenderEvent((msg) => {
      if (!msg) return;
      if (msg.event === 'progress') {
        setIsRendering(true);
        setRenderStatus('RUNNING');
        if (msg.percent != null) setRenderPercent(Math.round(msg.percent));
        if (msg.stage) setRenderStage(msg.stage);
        if (msg.candidate_id) setRenderMessage(`Rendering ${msg.candidate_id}: ${msg.stage}`);
      } else if (msg.event === 'completed' || msg.event === 'render_finished') {
        setIsRendering(false);
        setRenderStatus('COMPLETED');
        setRenderPercent(100);
        setRenderMessage('All approved moments rendered successfully');
        if (activeJobId && window.electronAPI.getRenderOutputs) {
          window.electronAPI.getRenderOutputs(activeJobId).then(setRenderOutputs).catch(() => {});
        }
      } else if (msg.event === 'render_error' || msg.event === 'error') {
        setIsRendering(false);
        setRenderStatus('FAILED');
        setError(msg.message || 'Rendering error occurred');
      } else if (msg.event === 'render_canceled') {
        setIsRendering(false);
        setRenderStatus('CANCELED');
        setRenderMessage('Rendering canceled by user');
      }
    });
    return cleanup;
  }, [activeJobId]);

  // Currently active candidate moment
  const selectedCandidate = useMemo(() => {
    return candidates.find((c) => c.id === selectedCandidateId) || null;
  }, [candidates, selectedCandidateId]);

  // Persist review state updates to backend
  const persistReviewState = useCallback(async (updatedCandidates) => {
    if (!activeJobId || !window.electronAPI) return;
    const candidatesDict = {};
    for (const c of updatedCandidates) {
      candidatesDict[c.id] = {
        status: c.status,
        trim_start_sec: c.trim_start_sec,
        trim_end_sec: c.trim_end_sec,
        crop_offset_x: c.crop_offset_x,
        notes: c.notes,
      };
    }
    const statePayload = {
      version: 1,
      job_id: activeJobId,
      candidates: candidatesDict,
    };
    try {
      await window.electronAPI.saveReviewState(activeJobId, statePayload);
    } catch (err) {
      console.error('Failed to save review state:', err);
    }
  }, [activeJobId]);

  // Update candidate status (PENDING / APPROVED / REJECTED)
  const handleUpdateStatus = (candidateId, newStatus) => {
    setCandidates((prev) => {
      const next = prev.map((c) => (c.id === candidateId ? { ...c, status: newStatus } : c));
      persistReviewState(next);
      return next;
    });
  };

  // Update trim bounds
  const handleTrimChange = ({ trimStartSec, trimEndSec }) => {
    if (!selectedCandidateId) return;
    setCandidates((prev) => {
      const next = prev.map((c) => {
        if (c.id === selectedCandidateId) {
          return {
            ...c,
            trim_start_sec: trimStartSec,
            trim_end_sec: trimEndSec,
          };
        }
        return c;
      });
      persistReviewState(next);
      return next;
    });
  };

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
    setCandidates((prev) => {
      const next = prev.map((c) => (c.id === selectedCandidateId ? { ...c, crop_offset_x: newOffset } : c));
      persistReviewState(next);
      return next;
    });
  };

  // Update notes
  const handleUpdateNotes = (notes) => {
    if (!selectedCandidateId) return;
    setCandidates((prev) => {
      const next = prev.map((c) => (c.id === selectedCandidateId ? { ...c, notes } : c));
      persistReviewState(next);
      return next;
    });
  };

  // Programmatic seek helper
  const handleSeek = (sec) => {
    setSeekTargetSec(sec);
    setCurrentPlaySec(sec);
  };

  // Candidate selection from queue
  const handleSelectCandidate = (cand) => {
    setSelectedCandidateId(cand.id);
    handleSeek(cand.trim_start_sec);
  };

  // Confirm export handoff contract
  const handleConfirmExport = async () => {
    if (!selectedVod || !activeJobId || !window.electronAPI) {
      throw new Error('Missing active VOD or job ID for handoff export');
    }

    const approvedList = candidates.filter((c) => c.status === 'APPROVED');
    if (approvedList.length === 0) {
      throw new Error('No candidates approved for export');
    }

    const handoffPayload = {
      job_id: activeJobId,
      vod_id: selectedVod.id,
      source_path: selectedVod.storedPath || '',
      source_duration_sec: selectedVod.meta?.duration || 0,
      approved_candidates: approvedList.map((c) => ({
        candidate_id: c.id,
        scenario: c.scenario,
        confidence: c.confidence,
        concordance: c.concordance,
        original_start_sec: c.original_start_sec,
        original_end_sec: c.original_end_sec,
        trim_start_sec: c.trim_start_sec,
        trim_end_sec: c.trim_end_sec,
        crop_9_16: {
          x_offset_pct: c.crop_offset_x ?? 0.50,
          top_band_px: 460,
          center_band_px: 1000,
          bottom_band_px: 460,
        },
        watermark: {
          text: '[ SIDE ] • oX',
          anchor_y: 428,
        },
        subtitle: {
          anchor_y: 1562,
          font: 'Bungee',
        },
        speech_text: (c.speech_segments || []).map((s) => s.text).join(' '),
        speech_segments: c.speech_segments || [],
        acoustic_events: c.acoustic_events || [],
        notes: c.notes || '',
      })),
    };

    return await window.electronAPI.exportRendererHandoff(activeJobId, handoffPayload);
  };

  // Start analysis job for currently selected VOD
  const handleStartAnalysis = async () => {
    if (!selectedVod || !window.electronAPI) return;
    setIsAnalyzing(true);
    setAnalysisStatus('RUNNING');
    setAnalysisPercent(0);
    setAnalysisStage('PREPARING');
    setAnalysisMessage('Starting analysis worker...');
    setError(null);
    try {
      const res = await window.electronAPI.startAnalysis({
        vodId: selectedVod.id,
        vodPath: selectedVod.storedPath,
        durationSec: selectedVod.meta?.duration || 0,
        hasAudio: true,
        hasVideo: true,
      });
      setActiveJobId(res.jobId);
    } catch (err) {
      setIsAnalyzing(false);
      setAnalysisStatus('FAILED');
      setError(`Failed to start analysis: ${err.message}`);
    }
  };

  // Cancel currently running analysis job
  const handleCancelAnalysis = async () => {
    if (!activeJobId || !window.electronAPI) return;
    setAnalysisMessage('Sending cancellation signal...');
    try {
      await window.electronAPI.cancelAnalysis(activeJobId);
      setIsAnalyzing(false);
      setAnalysisStatus('CANCELED');
      setAnalysisMessage('Analysis canceled by user');
    } catch (err) {
      setError(`Failed to cancel analysis: ${err.message}`);
    }
  };

  // Start render for approved candidates
  const handleStartRender = async () => {
    if (!activeJobId || !window.electronAPI) return;
    try {
      setIsRendering(true);
      setRenderStatus('RUNNING');
      setRenderPercent(0);
      setRenderStage('INITIALIZING');
      setRenderMessage('Preparing render orchestrator...');
      setError(null);
      await handleConfirmExport();
      await window.electronAPI.startRender({ jobId: activeJobId, engine: 'remotion' });
    } catch (err) {
      setIsRendering(false);
      setRenderStatus('FAILED');
      setError(`Failed to start render: ${err.message}`);
    }
  };

  // Cancel running render
  const handleCancelRender = async () => {
    if (!activeJobId || !window.electronAPI) return;
    try {
      await window.electronAPI.cancelRender(activeJobId);
      setIsRendering(false);
      setRenderStatus('CANCELED');
      setRenderMessage('Render canceled by user');
    } catch (err) {
      console.error('Failed to cancel render:', err);
    }
  };

  const approvedCount = candidates.filter((c) => c.status === 'APPROVED').length;
  const videoSrc = selectedVod ? `vod-media://vod/${encodeURIComponent(selectedVod.id)}` : null;

  return (
    <div style={styles.workspace}>
      {/* Workspace Top Header Bar */}
      <header style={styles.header}>
        <div style={styles.headerLeft}>
          <Film size={18} aria-hidden="true" style={{ color: '#38bdf8' }} />
          <h1 style={styles.h1}>Highlight Review Workspace</h1>

          {/* VOD Selector Dropdown */}
          <select
            value={selectedVodId || ''}
            onChange={(e) => setSelectedVodId(e.target.value)}
            style={styles.vodSelect}
            aria-label="Select VOD to review"
          >
            {vods.map((v) => (
              <option key={v.id} value={v.id}>
                {v.originalName} ({v.meta?.duration ? `${Math.round(v.meta.duration)}s` : 'Unknown'})
              </option>
            ))}
          </select>
        </div>

        <div style={styles.headerRight}>
          {isAnalyzing ? (
            <button
              style={styles.cancelJobBtn}
              onClick={handleCancelAnalysis}
              title="Cancel running analysis job"
              aria-label="Cancel running analysis job"
            >
              <XCircle size={14} aria-hidden="true" />
              <span>Cancel Analysis</span>
            </button>
          ) : (
            <button
              style={styles.runAnalysisBtn}
              onClick={handleStartAnalysis}
              disabled={!selectedVod}
              title="Run AI highlight analysis on selected VOD"
              aria-label="Run AI highlight analysis"
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>{candidates.length > 0 ? 'Re-analyze VOD' : 'Run AI Analysis'}</span>
            </button>
          )}

          <button
            style={styles.refreshBtn}
            onClick={loadWorkspaceData}
            title="Reload analysis evidence"
            aria-label="Reload analysis evidence"
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>Reload</span>
          </button>

          <button
            style={{
              ...styles.exportBtn,
              ...(approvedCount === 0 ? styles.exportBtnDisabled : {}),
            }}
            onClick={() => setIsExportModalOpen(true)}
            disabled={approvedCount === 0}
            title={approvedCount === 0 ? 'Approve at least 1 candidate to export handoff' : 'Export Handoff Contract'}
            aria-label="Export Handoff Contract for Rendering"
          >
            <Download size={14} aria-hidden="true" />
            <span>Export Handoff ({approvedCount})</span>
          </button>

          <button
            style={{
              ...styles.renderBtn,
              ...(approvedCount === 0 || isRendering ? styles.exportBtnDisabled : {}),
            }}
            onClick={handleStartRender}
            disabled={approvedCount === 0 || isRendering}
            title={approvedCount === 0 ? 'Approve at least 1 candidate to render' : 'Render approved moments into branded vertical MP4 videos'}
            aria-label="Render approved moments into branded vertical MP4 videos"
          >
            <Film size={14} aria-hidden="true" />
            <span>{isRendering ? 'Rendering...' : `Render MP4 (${approvedCount})`}</span>
          </button>
        </div>
      </header>

      {/* Analysis Progress Banner */}
      {(isAnalyzing || analysisStatus === 'RUNNING') && (
        <div style={styles.analysisBanner} role="status" aria-live="polite">
          <div style={styles.bannerInfo}>
            <div style={styles.bannerTitleRow}>
              <span style={styles.stageBadge}>{analysisStage || 'ANALYZING'}</span>
              <span style={styles.bannerPercent}>{analysisPercent}%</span>
              <span style={styles.bannerMsg}>{analysisMessage}</span>
            </div>
            <div style={styles.progressBarBg}>
              <div style={{ ...styles.progressBarFill, width: `${analysisPercent}%` }} />
            </div>
          </div>
          <button
            style={styles.bannerCancelBtn}
            onClick={handleCancelAnalysis}
            aria-label="Cancel active analysis"
          >
            <XCircle size={13} aria-hidden="true" />
            Cancel
          </button>
        </div>
      )}

      {/* Render Progress Banner */}
      {(isRendering || renderStatus === 'RUNNING') && (
        <div style={styles.renderBanner} role="status" aria-live="polite">
          <div style={styles.bannerInfo}>
            <div style={styles.bannerTitleRow}>
              <span style={styles.renderStageBadge}>{renderStage || 'RENDERING'}</span>
              <span style={styles.bannerPercent}>{renderPercent}%</span>
              <span style={styles.bannerMsg}>{renderMessage}</span>
            </div>
            <div style={styles.progressBarBg}>
              <div style={{ ...styles.progressBarFill, width: `${renderPercent}%`, background: '#22c55e' }} />
            </div>
          </div>
          <button
            style={styles.bannerCancelBtn}
            onClick={handleCancelRender}
            aria-label="Cancel active render"
          >
            <XCircle size={13} aria-hidden="true" />
            Cancel
          </button>
        </div>
      )}

      {renderStatus === 'COMPLETED' && (
        <div style={styles.renderSuccessBanner} role="status">
          <CheckCircle2 size={14} aria-hidden="true" style={{ color: '#22c55e' }} />
          <span>Render completed: {renderOutputs.length > 0 ? `${renderOutputs.length} vertical MP4s saved to out/renders/${activeJobId}` : 'Branded vertical MP4 saved to out/renders/'}</span>
        </div>
      )}

      {analysisStatus === 'CANCELED' && (
        <div style={styles.canceledBanner} role="status">
          <AlertCircle size={14} aria-hidden="true" />
          <span>Analysis was canceled by user. Partial results saved.</span>
        </div>
      )}

      {error && (
        <div style={styles.errorAlert} role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {/* Main Workspace 3-Column Layout */}
      <div style={styles.mainGrid}>
        {/* Left Column: Candidate Queue */}
        <section style={styles.leftCol} aria-label="Highlight candidates">
          <CandidateQueue
            candidates={candidates}
            selectedCandidateId={selectedCandidateId}
            onSelectCandidate={handleSelectCandidate}
            onUpdateStatus={handleUpdateStatus}
          />
        </section>

        {/* Center Column: Master Player + 9:16 Crop Guide + Trim Timeline */}
        <section style={styles.centerCol} aria-label="Master player and trim controls">
          <MasterPlayer
            src={videoSrc}
            trimStartSec={selectedCandidate?.trim_start_sec || 0}
            trimEndSec={selectedCandidate?.trim_end_sec || selectedVod?.meta?.duration || 30}
            cropOffsetX={selectedCandidate?.crop_offset_x ?? 0.50}
            onChangeCropOffsetX={handleChangeCropOffsetX}
            onTimeUpdate={setCurrentPlaySec}
            seekTargetSec={seekTargetSec}
          />

          <TrimTimeline
            currentSec={currentPlaySec}
            totalDurationSec={selectedVod?.meta?.duration || 100}
            originalStartSec={selectedCandidate?.original_start_sec || 0}
            originalEndSec={selectedCandidate?.original_end_sec || 30}
            trimStartSec={selectedCandidate?.trim_start_sec || 0}
            trimEndSec={selectedCandidate?.trim_end_sec || 30}
            onTrimChange={handleTrimChange}
            onSeek={handleSeek}
            onResetTrim={handleResetTrim}
          />
        </section>

        {/* Right Column: Evidence Inspector */}
        <section style={styles.rightCol} aria-label="Evidence and transcripts">
          <EvidenceInspector
            candidate={selectedCandidate}
            onSeek={handleSeek}
            onUpdateNotes={handleUpdateNotes}
          />
        </section>
      </div>

      {/* Export Handoff Modal */}
      <ExportHandoffModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        approvedCandidates={candidates.filter((c) => c.status === 'APPROVED')}
        vod={selectedVod}
        jobId={activeJobId}
        onConfirmExport={handleConfirmExport}
        onStartRender={handleStartRender}
      />
    </div>
  );
}

const styles = {
  workspace: {
    display: 'flex',
    flexDirection: 'column',
    height: '100vh',
    background: '#0a0a0c',
    color: '#e4e4e7',
    overflow: 'hidden',
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '10px 18px',
    background: '#121214',
    borderBottom: '1px solid #27272a',
    flexShrink: 0,
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
  },
  h1: {
    fontSize: 15,
    fontWeight: 700,
    color: '#ffffff',
    margin: 0,
    letterSpacing: '0.02em',
  },
  vodSelect: {
    background: '#1c1c1f',
    border: '1px solid #27272a',
    borderRadius: 4,
    color: '#e4e4e7',
    fontSize: 12,
    padding: '4px 8px',
    outline: 'none',
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },
  runAnalysisBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 5,
    background: '#15803d',
    border: '1px solid #22c55e',
    color: '#ffffff',
    padding: '6px 12px',
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
  },
  cancelJobBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 5,
    background: '#b91c1c',
    border: '1px solid #ef4444',
    color: '#ffffff',
    padding: '6px 12px',
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
  },
  refreshBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    background: '#1c1c1f',
    border: '1px solid #27272a',
    color: '#a1a1aa',
    padding: '6px 10px',
    borderRadius: 4,
    fontSize: 12,
    cursor: 'pointer',
  },
  exportBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: '#0284c7',
    border: '1px solid #38bdf8',
    color: '#ffffff',
    padding: '6px 12px',
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    transition: 'background 0.15s, opacity 0.15s',
  },
  exportBtnDisabled: {
    opacity: 0.5,
    cursor: 'not-allowed',
    background: '#27272a',
    border: '1px solid #3f3f46',
  },
  renderBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: '#16a34a',
    border: '1px solid #22c55e',
    color: '#ffffff',
    padding: '6px 12px',
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    transition: 'all 0.15s ease',
  },
  renderBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    background: '#042f2e',
    borderBottom: '1px solid #14b8a6',
    padding: '8px 18px',
    color: '#ccfbf1',
    flexShrink: 0,
  },
  renderStageBadge: {
    fontSize: 10,
    fontWeight: 700,
    fontFamily: 'monospace',
    color: '#4ade80',
    background: '#14532d',
    padding: '1px 6px',
    borderRadius: 3,
  },
  renderSuccessBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: 'rgba(34, 197, 94, 0.15)',
    borderBottom: '1px solid #22c55e',
    color: '#4ade80',
    padding: '6px 18px',
    fontSize: 11,
  },
  errorAlert: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: 'rgba(239, 68, 68, 0.15)',
    borderBottom: '1px solid #ef4444',
    color: '#ef4444',
    padding: '8px 18px',
    fontSize: 12,
  },
  analysisBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
    background: '#082f49',
    borderBottom: '1px solid #0284c7',
    padding: '8px 18px',
  },
  bannerInfo: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  bannerTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },
  stageBadge: {
    fontSize: 10,
    fontWeight: 700,
    fontFamily: 'monospace',
    color: '#38bdf8',
    background: '#0c4a6e',
    padding: '1px 6px',
    borderRadius: 3,
  },
  bannerPercent: {
    fontSize: 11,
    fontWeight: 700,
    fontFamily: 'monospace',
    color: '#ffffff',
  },
  bannerMsg: {
    fontSize: 11,
    color: '#bae6fd',
  },
  progressBarBg: {
    height: 4,
    background: 'rgba(255, 255, 255, 0.15)',
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressBarFill: {
    height: '100%',
    background: '#38bdf8',
    transition: 'width 0.2s',
  },
  bannerCancelBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    background: '#7f1d1d',
    border: '1px solid #ef4444',
    color: '#fca5a5',
    padding: '4px 8px',
    borderRadius: 4,
    fontSize: 11,
    cursor: 'pointer',
  },
  canceledBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: 'rgba(245, 158, 11, 0.15)',
    borderBottom: '1px solid #f59e0b',
    color: '#f59e0b',
    padding: '6px 18px',
    fontSize: 11,
  },
  mainGrid: {
    flex: 1,
    display: 'grid',
    gridTemplateColumns: '320px 1fr 340px',
    gap: 12,
    padding: 12,
    overflow: 'hidden',
  },
  leftCol: {
    height: '100%',
    overflow: 'hidden',
  },
  centerCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    height: '100%',
    overflowY: 'auto',
  },
  rightCol: {
    height: '100%',
    overflow: 'hidden',
  },
};
